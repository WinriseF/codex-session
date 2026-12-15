//! Read only the supplied stdin stream. No directory discovery.
use codex_session_core::Analyzer;
use std::io::{self, Read};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut reader = io::stdin().lock();
    let mut buffer = [0; 64 * 1024];
    let mut analyzer = Analyzer::default();
    loop {
        let size = reader.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        analyzer.push(&buffer[..size]).map_err(|e| e.code())?;
    }
    let summary = analyzer.finish().map_err(|e| e.code())?;
    serde_json::to_writer(io::stdout().lock(), &summary)?;
    Ok(())
}
