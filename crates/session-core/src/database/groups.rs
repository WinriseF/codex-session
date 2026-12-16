//! Bounded per-file aggregates. Representatives reference immutable step
//! positions so the index owns no model names or directory strings.
use super::{Counts, Error, Step};

const MAX_GROUPS: usize = 32;

pub(super) struct Group {
    pub index: usize,
    pub count: usize,
    pub totals: Counts,
}

pub(super) fn build(steps: &[Step]) -> Result<Vec<Group>, Error> {
    let mut groups: Vec<Group> = Vec::new();
    if steps.len() < 64 {
        return Ok(groups);
    }
    for (index, step) in steps.iter().enumerate() {
        let found = groups.iter_mut().find(|g| {
            let first = &steps[g.index];
            first.model == step.model && first.cwd == step.cwd
        });
        if let Some(g) = found {
            g.totals.add(step.usage)?;
            g.count += 1;
        } else if groups.len() == MAX_GROUPS {
            // Keep exact results for high-cardinality sources by scanning on demand.
            return Ok(Vec::new());
        } else {
            groups.push(Group {
                index,
                count: 1,
                totals: step.usage,
            });
        }
    }
    Ok(groups)
}
