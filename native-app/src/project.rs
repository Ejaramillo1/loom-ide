use std::path::{Path, PathBuf};

// Resolve from the installed executable, never from the machine that compiled it.
pub fn root_for(executable: &Path) -> PathBuf {
    executable
        .ancestors()
        .skip(1)
        .find(|dir| dir.join(".loom-project.json").is_file())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| executable.parent().unwrap_or(Path::new(".")).to_path_buf())
}

pub fn default_vault() -> PathBuf {
    let executable = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("living-workbench"));
    root_for(&executable).join("Research Vault")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relocated_binary_keeps_its_vault_in_the_moved_project() {
        let root =
            std::env::temp_dir().join(format!("loom-project-{}", crate::knowledge::new_id()));
        let installed = root.join("moved-project");
        std::fs::create_dir_all(installed.join("bin")).unwrap();
        std::fs::write(installed.join(".loom-project.json"), "{}").unwrap();
        assert_eq!(root_for(&installed.join("bin/living-workbench")), installed);
        assert_eq!(
            root_for(&root.join("standalone/living-workbench")),
            root.join("standalone")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
