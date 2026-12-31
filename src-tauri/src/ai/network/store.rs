//! Saved servers and subscriptions of the built-in Xray: one DPAPI-encrypted file, `data/secrets/xray.bin`.
//! Links, subscription addresses, user ids and passwords never exist on disk in plain text, and the webview only ever
//! receives the `ProfileInfo` view.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::links::Server;
use crate::ai::remote::secrets;

pub const MAX_PROFILES: usize = 500;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub address: String,
    pub port: u16,
    pub network: String,
    pub security: String,
    pub outbound: Value,
    #[serde(default)]
    pub warnings: Vec<String>,
    /// Id of the subscription it came from.
    #[serde(default)]
    pub subscription: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Store {
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default)]
    pub subscriptions: Vec<Subscription>,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default)]
    pub next_id: u64,
}

/// What the webview may see of a profile.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInfo {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub address: String,
    pub port: u16,
    pub network: String,
    pub security: String,
    pub warnings: Vec<String>,
    pub subscription: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SubscriptionInfo {
    pub id: String,
    pub name: String,
}

impl Profile {
    pub fn info(&self) -> ProfileInfo {
        ProfileInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            protocol: self.protocol.clone(),
            address: self.address.clone(),
            port: self.port,
            network: self.network.clone(),
            security: self.security.clone(),
            warnings: self.warnings.clone(),
            subscription: self.subscription.clone(),
        }
    }
}

impl Store {
    fn id(&mut self, prefix: &str) -> String {
        self.next_id += 1;
        format!("{prefix}{}", self.next_id)
    }

    /// Adds servers, skipping ones that are already saved. Returns how many were added.
    pub fn add(&mut self, servers: Vec<Server>, subscription: Option<&str>) -> Result<usize, String> {
        let mut added = 0;
        for s in servers {
            if self.profiles.iter().any(|p| p.outbound == s.outbound) {
                continue;
            }
            if self.profiles.len() >= MAX_PROFILES {
                return Err(format!("at most {MAX_PROFILES} servers can be saved; remove some first"));
            }
            let id = self.id("p");
            self.profiles.push(Profile {
                id,
                name: s.name,
                protocol: s.protocol,
                address: s.address,
                port: s.port,
                network: s.network,
                security: s.security,
                outbound: s.outbound,
                warnings: s.warnings,
                subscription: subscription.map(str::to_string),
            });
            added += 1;
        }
        self.repair_active();
        Ok(added)
    }

    /// Creates the subscription (or finds the one with this address) and replaces its servers.
    pub fn set_subscription(&mut self, name: &str, url: &str, servers: Vec<Server>) -> Result<usize, String> {
        let id = match self.subscriptions.iter().find(|s| s.url == url) {
            Some(s) => s.id.clone(),
            None => {
                let id = self.id("s");
                let name = if name.trim().is_empty() { format!("Subscription {}", self.subscriptions.len() + 1) } else { name.trim().chars().take(60).collect() };
                self.subscriptions.push(Subscription { id: id.clone(), name, url: url.to_string() });
                id
            }
        };
        // Keep the choice when the same server is still in the new list.
        let chosen = self.active_profile().map(|p| p.outbound.clone());
        self.profiles.retain(|p| p.subscription.as_deref() != Some(id.as_str()));
        let added = self.add(servers, Some(&id))?;
        if let Some(o) = chosen {
            if let Some(p) = self.profiles.iter().find(|p| p.outbound == o) {
                self.active = Some(p.id.clone());
            }
        }
        Ok(added)
    }

    pub fn remove_profile(&mut self, id: &str) {
        self.profiles.retain(|p| p.id != id);
        self.repair_active();
    }

    pub fn remove_subscription(&mut self, id: &str) {
        self.subscriptions.retain(|s| s.id != id);
        self.profiles.retain(|p| p.subscription.as_deref() != Some(id));
        self.repair_active();
    }

    pub fn profile(&self, id: &str) -> Result<&Profile, String> {
        self.profiles.iter().find(|p| p.id == id).ok_or_else(|| "this server is not saved any more".to_string())
    }

    pub fn active_profile(&self) -> Option<&Profile> {
        let id = self.active.as_deref()?;
        self.profiles.iter().find(|p| p.id == id)
    }

    fn repair_active(&mut self) {
        if self.active_profile().is_none() {
            self.active = self.profiles.first().map(|p| p.id.clone());
        }
    }
}

pub fn load(file: &Path) -> Result<Store, String> {
    let blob = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Store::default()),
        Err(e) => return Err(format!("cannot read the saved servers: {e}")),
    };
    let plain = secrets::unprotect(&blob)
        .map_err(|_| "The saved servers cannot be decrypted (the folder was copied from another PC or Windows account). Delete data/secrets/xray.bin and import them again.".to_string())?;
    serde_json::from_slice(&plain).map_err(|_| "the saved server file is damaged (data/secrets/xray.bin)".to_string())
}

pub fn save(file: &Path, store: &Store) -> Result<(), String> {
    let plain = serde_json::to_vec(store).map_err(|e| e.to_string())?;
    let blob = secrets::protect(&plain)?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, blob).map_err(|e| format!("cannot save the servers: {e}"))?;
    crate::ai::net::rename_retry(&tmp, file)
}

#[cfg(test)]
mod tests {
    use super::super::links;
    use super::*;

    fn servers() -> Vec<Server> {
        links::parse(&links::tests::samples().join("\n")).unwrap().servers
    }

    #[test]
    fn duplicates_are_skipped_and_an_active_server_always_exists() {
        let mut s = Store::default();
        let n = s.add(servers(), None).unwrap();
        assert_eq!(n, links::tests::samples().len());
        assert_eq!(s.add(servers(), None).unwrap(), 0);
        let first = s.active.clone().unwrap();
        s.remove_profile(&first);
        assert!(s.active_profile().is_some());
    }

    #[test]
    fn refreshing_a_subscription_replaces_its_servers_and_keeps_the_choice() {
        let mut s = Store::default();
        s.set_subscription("", "https://x.example/sub", servers()).unwrap();
        s.active = Some(s.profiles[3].id.clone());
        let chosen = s.profiles[3].outbound.clone();
        s.set_subscription("", "https://x.example/sub", servers()).unwrap();
        assert_eq!((s.subscriptions.len(), s.profiles.len()), (1, links::tests::samples().len()));
        assert_eq!(s.active_profile().unwrap().outbound, chosen);
        let id = s.subscriptions[0].id.clone();
        s.remove_subscription(&id);
        assert!(s.profiles.is_empty() && s.active.is_none());
    }

    #[cfg(windows)]
    #[test]
    fn the_file_is_encrypted_and_reads_back() {
        let dir = std::env::temp_dir().join(format!("kk-xray-store-{}", std::process::id()));
        let file = dir.join("xray.bin");
        let mut s = Store::default();
        s.set_subscription("n", "https://x.example/token123", servers()).unwrap();
        save(&file, &s).unwrap();
        let raw = String::from_utf8_lossy(&std::fs::read(&file).unwrap()).into_owned();
        assert!(!raw.contains("token123") && !raw.contains("example.com") && !raw.contains("b831381d"));
        assert_eq!(load(&file).unwrap().profiles.len(), s.profiles.len());
        std::fs::write(&file, b"garbage").unwrap();
        assert!(load(&file).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_webview_view_has_no_secrets() {
        let mut s = Store::default();
        s.add(servers(), None).unwrap();
        for p in &s.profiles {
            let v = serde_json::to_string(&p.info()).unwrap();
            assert!(!v.contains("b831381d") && !v.contains("outbound") && !v.contains("MTIzNDU"), "{v}");
        }
    }
}
