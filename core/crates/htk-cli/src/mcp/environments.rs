//! The user's environments. The React desktop keeps them all in
//! `api-environments.json`; the Flutter desktop keeps one file each in
//! `api-environments/`. A change goes back to the file it came from.

use std::{
    fs::File,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

use super::collections::{self, text};

const FILE: &str = "api-environments.json";
const FOLDER: &str = "api-environments";

pub struct Environment {
    pub id: String,
    pub name: String,
    pub document: Value,
    /// Its own file, or `None` when it is stored in [`FILE`].
    path: Option<PathBuf>,
}

impl Environment {
    fn new(mut document: Value, path: Option<PathBuf>) -> Option<Self> {
        let id = match text(&document, "id") {
            "" => path.as_ref()?.file_stem()?.to_str()?.to_string(),
            id => id.to_string(),
        };
        let name = text(&document, "name").trim().to_string();
        // Saved secrets are looked up by it.
        document.as_object_mut()?.insert("id".into(), json!(id));
        Some(Self {
            id,
            name,
            document,
            path,
        })
    }
}

/// The whole of [`FILE`], or an empty one. A damaged file is an error, so that
/// it is never replaced.
fn read_file(root: &Path) -> Result<Value, String> {
    let empty = json!({"version": 1, "environments": []});
    let raw = match std::fs::read_to_string(root.join(FILE)) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(empty),
        Err(error) => return Err(format!("Could not read {FILE}: {error}")),
    };
    if raw.trim().is_empty() {
        return Ok(empty);
    }
    let stored = match serde_json::from_str(&raw) {
        // An older file is just the list.
        Ok(Value::Array(list)) => json!({"version": 1, "environments": list}),
        Ok(stored) => stored,
        Err(_) => Value::Null,
    };
    if stored["environments"].is_array() {
        Ok(stored)
    } else {
        Err(format!(
            "{FILE} is damaged. Ask the user to check Environments in the HTK desktop app."
        ))
    }
}

pub fn load(root: &Path) -> Result<Vec<Environment>, String> {
    let stored = read_file(root)?;
    let mut environments: Vec<Environment> = stored["environments"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|document| Environment::new(document.clone(), None))
        .collect();
    for entry in std::fs::read_dir(root.join(FOLDER))
        .into_iter()
        .flatten()
        .flatten()
    {
        let path = entry.path();
        if path.extension().is_none_or(|extension| extension != "json") {
            continue;
        }
        let document = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .filter(Value::is_object);
        let environment = document.and_then(|document| Environment::new(document, Some(path)));
        environments.extend(
            environment.filter(|found| environments.iter().all(|known| known.id != found.id)),
        );
    }
    environments.sort_by(|a, b| (&a.name, &a.id).cmp(&(&b.name, &b.id)));
    Ok(environments)
}

pub fn find(root: &Path, wanted: &str) -> Result<Environment, String> {
    let mut environments = load(root)?;
    let known: Vec<String> = environments
        .iter()
        .map(|item| format!("{} ({})", item.name, item.id))
        .collect();
    if let Some(index) = environments.iter().position(|item| item.id == wanted) {
        return Ok(environments.swap_remove(index));
    }
    environments.retain(|item| item.name.eq_ignore_ascii_case(wanted));
    match environments.len() {
        0 => Err(format!(
            "No environment {wanted:?}. Saved environments: {}.",
            if known.is_empty() {
                "none".to_string()
            } else {
                known.join(", ")
            }
        )),
        1 => Ok(environments.remove(0)),
        _ => Err(format!(
            "Several environments are named {wanted:?}; use an id: {}",
            environments
                .iter()
                .map(|item| item.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// Held until the returned file is dropped, so that two AI tools cannot undo
/// each other's change.
fn lock(root: &Path) -> Result<File, String> {
    File::create(root.join(".api-environments.lock"))
        .and_then(|file| file.lock().map(|()| file))
        .map_err(|error| format!("Could not lock the environments: {error}"))
}

fn write(path: &Path, document: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(document).map_err(|error| error.to_string())?;
    htk_core::atomic_write(path, &bytes).map_err(|error| error.to_string())
}

/// Set variables in one environment. Nothing is written when one is refused.
pub fn set_variables(root: &Path, wanted: &str, variables: &Value) -> Result<Value, String> {
    let _lock = lock(root)?;
    let mut environment = find(root, wanted)?;
    let mut result = collections::set_variables(&mut environment.document, variables)?;
    match &environment.path {
        Some(path) => write(path, &environment.document)?,
        None => {
            let mut stored = read_file(root)?;
            let slot = stored["environments"]
                .as_array_mut()
                .into_iter()
                .flatten()
                .find(|item| text(item, "id") == environment.id)
                .ok_or("The environment was removed meanwhile.")?;
            *slot = environment.document;
            write(&root.join(FILE), &stored)?;
        }
    }
    result["environment"] = json!(environment.name);
    result["id"] = json!(environment.id);
    Ok(result)
}

pub fn create(root: &Path, name: &str, variables: Option<&Value>) -> Result<Value, String> {
    let _lock = lock(root)?;
    let existing = load(root)?
        .into_iter()
        .find(|item| item.name.eq_ignore_ascii_case(name));
    if let Some(existing) = existing {
        return Err(format!(
            "Environment {:?} already exists (id {}). Use set_variables to change it.",
            existing.name, existing.id
        ));
    }
    let id = collections::new_id("env");
    let mut document = json!({"version": 1, "id": id, "name": name, "variables": []});
    let mut result = match variables {
        Some(variables) => collections::set_variables(&mut document, variables)?,
        None => json!({}),
    };
    let mut stored = read_file(root)?;
    stored["environments"]
        .as_array_mut()
        .expect("read_file checked the list")
        .push(document);
    write(&root.join(FILE), &stored)?;
    result["action"] = json!("created");
    result["environment"] = json!(name);
    result["id"] = json!(id);
    Ok(result)
}
