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
    api.visit::<core::timeline::Order>();
    api.visit::<core::timeline::import::Snapshot>();
    api.visit::<core::media::Report>();
    api.visit::<core::audit::search::conversation::Page>();
    api.visit::<core::audit::command::shell::Analysis>();
    api.visit::<core::audit::tools::detail::Page>();
    api.visit::<core::audit::tools::detail::Summary>();
    api.visit::<core::audit::files::evidence::Audit>();
    api.visit::<core::audit::archive::Projection>();
    api.visit::<core::audit::archive::plan::Export>();
    api.visit::<core::audit::pricing::Estimate>();
    api.visit::<core::audit::pricing::Bucket>();
    for declaration in api.types.values() {
        println!("export {declaration}");
    }
}
