use std::{
    ffi::OsString,
    fs::OpenOptions,
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt as _,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use piping_inventory_domain::{
    access_control::{
        application::{UserApiTokenService, recovery_approval::VerifiedRecoveryApproval},
        infrastructure::persistence::{SqlxUserApiTokenRepository, SqlxUserRepository},
    },
    config::ApiTokenConfig,
};
use sqlx::postgres::PgPoolOptions;

const MAX_APPROVAL_BYTES: u64 = 8192;

#[derive(Debug, thiserror::Error)]
#[error("recovery token refused")]
pub(super) struct RecoveryTokenRefused;

pub(super) async fn run(args: impl Iterator<Item = OsString>) -> Result<(), RecoveryTokenRefused> {
    let [
        command,
        approve_flag,
        approve_path,
        output_flag,
        output_path,
    ]: [OsString; 5] = args
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| RecoveryTokenRefused)?;
    if command != "issue-recovery-token"
        || approve_flag != "--approval-file"
        || output_flag != "--output-file"
    {
        return Err(RecoveryTokenRefused);
    }
    let authority =
        std::env::var("PIPING_RECOVERY_AUTHORITY_JSON").map_err(|_| RecoveryTokenRefused)?;
    let approval =
        VerifiedRecoveryApproval::verify(&read_approval(Path::new(&approve_path))?, &authority)
            .map_err(|_| RecoveryTokenRefused)?;

    let output_path = PathBuf::from(output_path);
    if output_path.file_name().is_none() {
        return Err(RecoveryTokenRefused);
    }
    match output_path.symlink_metadata() {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err(RecoveryTokenRefused),
    }
    let parent = output_path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut output = tempfile::NamedTempFile::new_in(parent).map_err(|_| RecoveryTokenRefused)?;
    let database_url =
        std::env::var("PIPING_RECOVERY_DATABASE_URL").map_err(|_| RecoveryTokenRefused)?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&database_url)
        .await
        .map_err(|_| RecoveryTokenRefused)?;
    let service = UserApiTokenService::new(
        Arc::new(SqlxUserApiTokenRepository::new(pool.clone())),
        Arc::new(SqlxUserRepository::new(pool)),
        ApiTokenConfig::default(),
        None,
    );
    let issued = service
        .create_for_recovery(&approval)
        .await
        .map_err(|_| RecoveryTokenRefused)?;
    output
        .write_all(issued.raw_token.as_bytes())
        .and_then(|()| output.as_file().sync_all())
        .map_err(|_| RecoveryTokenRefused)?;
    output
        .persist_noclobber(output_path)
        .map_err(|_| RecoveryTokenRefused)?;
    println!("recovery token issued");
    Ok(())
}

fn read_approval(path: &Path) -> Result<Vec<u8>, RecoveryTokenRefused> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| RecoveryTokenRefused)?;
    let metadata = file.metadata().map_err(|_| RecoveryTokenRefused)?;
    if !metadata.is_file() || metadata.len() > MAX_APPROVAL_BYTES {
        return Err(RecoveryTokenRefused);
    }
    let mut data = Vec::new();
    let length = file
        .take(MAX_APPROVAL_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|_| RecoveryTokenRefused)?;
    if length as u64 > MAX_APPROVAL_BYTES {
        return Err(RecoveryTokenRefused);
    }
    Ok(data)
}
