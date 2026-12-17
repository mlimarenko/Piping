//! Sync NetBox provider implementations and their re-exports.
pub mod immutable_inventory_source;
pub mod netbox_dataflow_source;
pub mod netbox_inventory_capture;
pub mod netbox_inventory_source;
pub mod netbox_mapped_update;
pub mod netbox_provider;
pub mod netbox_snapshot_capture;
mod netbox_source_catalogue;
mod netbox_source_projection;
mod proxmox_inventory_source;
pub mod proxmox_read_transport;
mod proxmox_sample;
mod proxmox_source_catalogue;

pub use immutable_inventory_source::ImmutableInventorySource;
pub use netbox_inventory_capture::{CaptureOptions, NetboxInventoryCapture, capture_inventory};
pub use netbox_inventory_source::NetboxInventorySource;
pub(crate) use netbox_inventory_source::record_from_value;
pub use netbox_provider::{NetboxProvider, SyncProvider};
pub use netbox_snapshot_capture::capture_snapshot;
pub use netbox_source_catalogue::catalogue_from_registry;
pub use proxmox_inventory_source::ProxmoxInventorySource;
pub use proxmox_read_transport::ProxmoxReadTransport;
pub use proxmox_sample::proxmox_sample_record;
pub use proxmox_source_catalogue::{
    ProxmoxSampleKind, proxmox_sample_kind, proxmox_source_catalogue,
};
