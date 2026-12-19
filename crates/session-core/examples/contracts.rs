//! Derive the npm declaration file from the SDK models. Compiled for the
//! build host only, never linked into the reader or its WASM modules.
use codex_session_core as core;
use std::{
    any::TypeId,
    collections::{BTreeMap, HashSet},
};
use ts_rs::{Config, TS, TypeVisitor};

struct Contracts {
    cfg: Config,
    seen: HashSet<TypeId>,
    types: BTreeMap<String, String>,
}

impl TypeVisitor for Contracts {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        if T::output_path().is_none() || !self.seen.insert(TypeId::of::<T>()) {
            return;
        }
        let name = T::ident(&self.cfg);
        let declaration = T::decl(&self.cfg);
        assert!(
            self.types.insert(name.clone(), declaration).is_none(),
            "conflicting contract {name}"
        );
        T::visit_dependencies(self);
    }
}

fn main() {
    let mut api = Contracts {
        cfg: Config::default().with_large_int("number"),
        seen: HashSet::new(),
        types: BTreeMap::new(),
    };
    api.visit::<core::Record>();
    api.visit::<core::Bucket>();
    api.visit::<core::Summary>();
    api.visit::<core::database::Metrics>();
    api.visit::<core::trace::Report>();
    api.visit::<core::timeline::Analytics>();
    api.visit::<core::timeline::activity::Analysis>();
    api.visit::<core::timeline::activity::snapshot::FileReport>();
    api.visit::<core::timeline::activity::snapshot::ImportReport>();
    api.visit::<core::timeline::Order>();
    api.visit::<core::timeline::import::Snapshot>();
    api.visit::<core::media::Report>();
    api.visit::<core::media::archive::Manifest>();
    api.visit::<core::media::archive::Package>();
    api.visit::<core::patch::Analysis>();
    api.visit::<core::audit::command::Token>();
    api.visit::<core::audit::command::Flags>();
    api.visit::<core::audit::source::Selection>();
    api.visit::<core::audit::search::directory::Matches>();
    api.visit::<core::audit::search::display::Inspection>();
    api.visit::<core::audit::archive::checks::Check>();
    api.visit::<core::audit::archive::Breakdown>();
    api.visit::<core::audit::search::conversation::Page>();
    api.visit::<core::audit::command::shell::Analysis>();
    api.visit::<core::audit::tools::detail::Page>();
    api.visit::<core::audit::tools::detail::Summary>();
    api.visit::<core::audit::files::evidence::Audit>();
    api.visit::<core::audit::files::evidence::CommandStats>();
    api.visit::<core::audit::archive::PageRow>();
    api.visit::<core::audit::archive::Totals>();
    api.visit::<core::audit::archive::Transform>();
    api.visit::<core::audit::archive::editor::Edit>();
    api.visit::<core::audit::archive::Effect>();
    api.visit::<core::audit::archive::Output>();
    api.visit::<core::audit::archive::plan::Export>();
    api.visit::<core::audit::archive::plan::Operation>();
    api.visit::<core::audit::archive::plan::Problem>();
    api.visit::<core::audit::pricing::Estimate>();
    api.visit::<core::audit::pricing::Bucket>();
    api.visit::<core::audit::pricing::Row>();
    let declarations = api
        .types
        .values()
        .map(|d| format!("export {d}\n"))
        .collect::<String>();
    // Generate the synchronous editor data on the build host, not in the WASM binary.
    let catalog = core::audit::archive::editor_policy();
    let usage = core::audit::pricing::Bucket::default();
    let tokens = core::audit::tools::detail::Counters::from(core::Counts::default());
    let coverage = core::timeline::activity::ParseCoverage::default();
    let tools = core::audit::tools::COMMAND_TOOLS;
    let outcomes = core::audit::files::evidence::CommandStats::outcomes();
    println!(
        "{}",
        serde_json::to_string(&(
            declarations,
            catalog,
            usage,
            tokens,
            coverage,
            tools,
            outcomes
        ))
        .unwrap()
    );
}
