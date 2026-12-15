//! Read one synthetic 64 KiB block from stdin, then replay it in memory.
use codex_session_core::Analyzer;
use std::{
    io::{self, Read},
    time::Instant,
};

fn main() {
    let blocks: usize = std::env::args().nth(1).unwrap().parse().unwrap();
    let mut block = [0; 65536];
    io::stdin().read_exact(&mut block).unwrap();
    let rows = block.iter().filter(|&&b| b == b'\n').count() * blocks;
    let mut times = Vec::new();
    for iteration in 0..=5 {
        let start = Instant::now();
        let mut analyzer = Analyzer::default();
        for _ in 0..blocks {
            analyzer.push(&block).unwrap();
        }
        let summary = analyzer.finish().unwrap();
        let elapsed = start.elapsed().as_secs_f64() * 1000.0;
        let output = serde_json::to_vec(&summary).unwrap();
        let serialized = start.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(summary.record_count, rows as u64);
        assert_eq!(summary.recognized_records, rows as u64);
        assert_eq!(summary.token_usage.total.unwrap().total, blocks as u64);
        assert_eq!(summary.token_usage.steps.len(), blocks);
        assert_eq!(summary.diagnostics.count, 0);
        if iteration != 0 {
            times.push((elapsed, serialized, output.len()));
        }
    }
    println!("{}", serde_json::to_string(&times).unwrap());
}
