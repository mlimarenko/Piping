//! Secret persistence module re-exports.
pub mod repositories;

pub use repositories::{
    DbSecretStore, NamedSecretIdentity, NamedSecretIdentitySearch, SecretRepository,
    SecretScopeSecrets, SqlxSecretRepository, create_named_secret_with_value_in_transaction,
};
