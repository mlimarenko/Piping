use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Identity of the authenticated recovery PAT, to be rechecked by the writer.
pub struct RecoveryRoleUse {
    pub(crate) token_id: Uuid,
    pub(crate) owner_user_id: Uuid,
}

/// Role assignment domain model (user or group to role).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoleAssignment {
    pub id: Uuid,
    pub user_id: Option<Uuid>,
    pub group_id: Option<Uuid>,
    pub role_id: Uuid,
}
