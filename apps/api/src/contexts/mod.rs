//! Bounded-context modules of the API: assistant, config, connection config, connections, device management, licensing, playbooks and setup. Inventory, monitoring and sync live in their respective libraries.
pub mod assistant;
pub mod config;
pub mod connection_config;
pub mod connections;
pub mod device_management;
pub mod event_rules;
pub mod licensing;
pub mod playbooks;
pub mod setup;
