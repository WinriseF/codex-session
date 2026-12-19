//! A per-reader event log shared by native streams and browser sessions.
use super::{Analysis, Bindings, Event, Sample, analyze_mode, projection::Patch};
use crate::Error;

// Keep complete pages stable for live append. Only the last, provisional
// record is rolled back following a snapshot.
const PAGE: usize = 1024;
const EVENT_BUDGET: usize = 48 << 20;
#[derive(Default)]
pub struct Log {
    bindings: Bindings,
    pages: Vec<Vec<Event>>,
    count: usize,
    patched: usize,
    bytes: usize,
    provisional: usize,
}
impl Log {
    pub fn append(&mut self, events: Vec<Event>, provisional: bool) -> Result<(), Error> {
        if self.count + events.len() > 250_000 {
            return Err(Error::Limit);
        }
        if provisional {
            self.provisional = events.len();
        }
        for event in events {
            self.bytes += event.retained_bytes();
            if self.bytes > EVENT_BUDGET {
                return Err(Error::Limit);
            }
            if self.count.is_multiple_of(PAGE) {
                self.pages.push(Vec::new())
            }
            self.pages.last_mut().unwrap().push(event);
            self.count += 1;
        }
        Ok(())
    }
    /// A detail body arrives before the patch flush for its page. Find
    /// the original physical record without assuming that every record
    /// generated a timeline event (oversized projections can be absent).
    pub fn attach(&mut self, seq: u32, edit: impl FnOnce(&mut Event)) -> Result<(), Error> {
        let seq = u64::from(seq);
        let page = self
            .pages
            .partition_point(|p| p.last().is_some_and(|e| e.sequence() < seq));
        let Some(rows) = self.pages.get_mut(page) else {
            return Ok(());
        };
        let Ok(index) = rows.binary_search_by_key(&seq, Event::sequence) else {
            return Ok(());
        };
        if page * PAGE + index < self.patched {
            return Err(Error::Limit);
        }
        let event = &mut rows[index];
        let before = event.retained_bytes();
        edit(event);
        self.bytes = self.bytes - before + event.retained_bytes();
        if self.bytes > EVENT_BUDGET {
            return Err(Error::Limit);
        }
        Ok(())
    }

    pub fn patch(&mut self, patches: Vec<Patch>) -> Result<(), Error> {
        let mut patches = patches.into_iter();
        while self.patched < self.count {
            let event = &mut self.pages[self.patched / PAGE][self.patched % PAGE];
            let retained = event.retained_bytes();
            if event.needs_patch() {
                let Some(patch) = patches.next() else {
                    break;
                };
                event.patch(patch)?;
            }
            self.bindings
                .apply(event, self.patched >= self.count - self.provisional);
            self.bytes = self.bytes - retained + event.retained_bytes();
            if self.bytes > EVENT_BUDGET {
                return Err(Error::Limit);
            }
            self.patched += 1;
        }
        if patches.len() != 0 {
            return Err(Error::Limit);
        }
        Ok(())
    }
    pub fn complete(
        &mut self,
        samples: Vec<Sample>,
        detail: bool,
        live: bool,
    ) -> Result<Analysis, Error> {
        self.patch(Vec::new())?;
        if self.count != self.patched {
            return Err(Error::Limit);
        }
        let result = analyze_mode(&self.pages, samples, detail)?;
        if live {
            self.restore()
        } else {
            *self = Self::default()
        }
        Ok(result)
    }

    fn restore(&mut self) {
        for _ in 0..std::mem::take(&mut self.provisional) {
            let page = self.pages.last_mut().unwrap();
            self.bytes -= page.pop().unwrap().retained_bytes();
            self.count -= 1;
            if page.is_empty() {
                self.pages.pop();
            }
        }
        self.patched = self.count;
    }
}
