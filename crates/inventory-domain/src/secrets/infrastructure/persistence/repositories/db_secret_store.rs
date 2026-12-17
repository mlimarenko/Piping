use async_trait::async_trait;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::errors::AppError;
use crate::secrets::application::SecretStore;
use crate::secrets::domain::{
    ResolvedCredential, ResolvedCredentialRevision, SECRET_KIND_FIELD, SECRET_KIND_NAMED,
};
use crate::secrets::infrastructure::crypto::{
    decrypt_secret, encrypt_secret, is_encrypted_secret_envelope,
};

#[derive(Clone)]
pub struct DbSecretStore {
    pool: PgPool,
}

impl DbSecretStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    pub(crate) fn decode_stored_secret(encrypted_value: &str) -> Result<String, AppError> {
        if is_encrypted_secret_envelope(encrypted_value) {
            return decrypt_secret(encrypted_value);
        }
        Err(AppError::Validation(
            "Secret payload is not encrypted with the canonical envelope format".to_string(),
        ))
    }

    /// Reads and decodes one stored value on the caller's connection, so a
    /// resolution batch sees the value in the same snapshot as its grants,
    /// bindings and target scope.
    ///
    /// The caller owns the transaction; this read neither begins, commits nor
    /// rolls back one.
    pub async fn get_secret_on_connection(
        connection: &mut PgConnection,
        secret_id: Uuid,
    ) -> Result<String, AppError> {
        let row = sqlx::query(
            r#"
            SELECT encrypted_value
            FROM secrets_store
            WHERE secret_id = $1
            "#,
        )
        .bind(secret_id)
        .fetch_optional(&mut *connection)
        .await
        .map_err(|e| AppError::Database(format!("Failed to get secret: {}", e)))?;

        let Some(row) = row else {
            return Err(AppError::MissingSecret(format!(
                "Secret not found: {}",
                secret_id
            )));
        };

        let encrypted: String = row
            .try_get("encrypted_value")
            .map_err(|e| AppError::Database(format!("Failed to read secret payload: {}", e)))?;
        Self::decode_stored_secret(&encrypted)
    }

    /// Locks the exact stored ciphertext for the caller's transaction. Its
    /// digest identifies this write, not the plaintext or the binding.
    /// A clear or a new encrypted value cannot interleave with a protected
    /// commit, including a write of the same plaintext under a new nonce.
    async fn lock_ciphertext(
        connection: &mut PgConnection,
        secret_id: Uuid,
        kind: &str,
        allow_protected: bool,
    ) -> Result<String, AppError> {
        let value: Option<String> = sqlx::query_scalar(
            "SELECT stored.encrypted_value FROM secrets_variable variable
             JOIN secrets_store stored ON stored.secret_id = variable.id
              WHERE variable.id = $1 AND variable.kind = $2 AND ($3 OR NOT variable.is_protected)
              FOR SHARE OF variable, stored NOWAIT",
        )
        .bind(secret_id)
        .bind(kind)
        .bind(allow_protected)
        .fetch_optional(&mut *connection)
        .await
        .map_err(crate::errors::classify_sqlx_nowait_error)?;
        value.ok_or_else(|| AppError::Forbidden("The delegated credential is unavailable".into()))
    }

    pub async fn resolve_named_value_locked(
        connection: &mut PgConnection,
        secret_id: Uuid,
    ) -> Result<ResolvedCredential, AppError> {
        let value = Self::lock_ciphertext(connection, secret_id, SECRET_KIND_NAMED, false).await?;
        let revision = credential_revision_of(&value);
        Ok(ResolvedCredential::new(
            secret_id,
            revision,
            Self::decode_stored_secret(&value)?,
        ))
    }

    pub async fn resolve_named_revision_locked(
        connection: &mut PgConnection,
        secret_id: Uuid,
    ) -> Result<ResolvedCredentialRevision, AppError> {
        let value = Self::lock_ciphertext(connection, secret_id, SECRET_KIND_NAMED, false).await?;
        Ok(ResolvedCredentialRevision::new(
            secret_id,
            credential_revision_of(&value),
        ))
    }

    /// Fetch a field value after its exact delegated binding has been locked.
    pub async fn resolve_field_value_locked(
        connection: &mut PgConnection,
        secret_id: Uuid,
    ) -> Result<ResolvedCredential, AppError> {
        let value = Self::lock_ciphertext(connection, secret_id, SECRET_KIND_FIELD, true).await?;
        Ok(ResolvedCredential::new(
            secret_id,
            credential_revision_of(&value),
            Self::decode_stored_secret(&value)?,
        ))
    }
}

/// One version of the encrypted value; a rewrite with a new nonce is a change.
pub(super) fn credential_revision_of(encrypted_value: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(encrypted_value.as_bytes()))
}

#[async_trait]
impl SecretStore for DbSecretStore {
    async fn get_secret(&self, secret_id: Uuid) -> Result<String, AppError> {
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|e| AppError::Database(format!("Failed to get secret: {}", e)))?;
        Self::get_secret_on_connection(&mut connection, secret_id).await
    }

    async fn set_secret(&self, secret_id: Uuid, value: &str) -> Result<(), AppError> {
        let encrypted = encrypt_secret(value)?;
        sqlx::query(
            r#"
            INSERT INTO secrets_store (secret_id, encrypted_value)
            VALUES ($1, $2)
            ON CONFLICT (secret_id)
            DO UPDATE SET encrypted_value = EXCLUDED.encrypted_value
            "#,
        )
        .bind(secret_id)
        .bind(encrypted)
        .execute(&self.pool)
        .await
        .map_err(|e| AppError::Database(format!("Failed to set secret: {}", e)))?;
        Ok(())
    }

    async fn delete_secret(&self, secret_id: Uuid) -> Result<(), AppError> {
        sqlx::query(
            r#"
            DELETE FROM secrets_store
            WHERE secret_id = $1
            "#,
        )
        .bind(secret_id)
        .execute(&self.pool)
        .await
        .map_err(|e| AppError::Database(format!("Failed to delete secret: {}", e)))?;
        Ok(())
    }

    async fn ensure_unique_key(
        &self,
        _scope_type: &str,
        _scope_id: Uuid,
        _key: &str,
    ) -> Result<(), AppError> {
        let _ = &self.pool;
        Ok(())
    }
}
