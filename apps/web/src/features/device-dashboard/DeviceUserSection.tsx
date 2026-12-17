import { useCallback, useRef, useState } from "react";
import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Pencil, Trash2, UserPlus } from "lucide-react";

import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { DropdownMenuItem } from "@/shared/ui-primitives/dropdown-menu";
import RowActions from "@/shared/ui-shared/RowActions";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import MultiSelect from "@/shared/ui-shared/MultiSelect";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/shared/ui-primitives/dialog";
import { getDeviceAuthorities, type DeviceNewUser, type DeviceUsers } from "@/features/device-dashboard/api";
import DeviceUserEditDialog from "@/features/device-dashboard/DeviceUserEditDialog";
import DeviceUserWriteDialog, {
  WritesDisabledBanner,
} from "@/features/device-dashboard/DeviceUserWriteDialog";
import type { PendingDeviceUserWrite } from "@/features/device-dashboard/deviceUserWrites";

type DeviceUser = DeviceUsers["users"][number];

interface DeviceUserSectionProps {
  targetId: string;
  users: DeviceUser[];
  /** `device_users:connection_target` and driver support permit adding users. */
  canCreate: boolean;
  /** `device_users:connection_target` and driver support permit editing users. */
  canUpdate: boolean;
  /** `device_users:connection_target` and driver support permit removing users. */
  canDelete: boolean;
  /** Driver structurally exposes its authority-token catalog. */
  hasAuthorityCatalog: boolean;
}

/**
 * The dashboard's Users section: the read-only account list plus, gated per
 * verdict, a per-account Remove control (`canDelete`) and an Add-user form
 * (`canCreate`). Every write is routed through {@link DeviceUserWriteDialog},
 * which previews the change (dry run) before an explicit Confirm applies it.
 */
const DeviceUserSection = ({
  targetId,
  users,
  canCreate,
  canUpdate,
  canDelete,
  hasAuthorityCatalog,
}: DeviceUserSectionProps) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const [pending, setPending] = useState<PendingDeviceUserWrite | null>(null);
  const [editingUser, setEditingUser] = useState<DeviceUser | null>(null);
  const rowInvoker = useRef<HTMLElement | null>(null);
  const addUserButton = useRef<HTMLButtonElement>(null);
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [writesDisabled, setWritesDisabled] = useState(false);
  const pendingWrites = useIsMutating({ mutationKey: ["device-user-write", targetId] });

  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [group, setGroup] = useState("");
  const [authorities, setAuthorities] = useState<string[]>([]);
  const [customAuthority, setCustomAuthority] = useState("");
  const [formError, setFormError] = useState("");

  const authorityQuery = useQuery({
    queryKey: ["device", targetId, "authorities"],
    queryFn: () => getDeviceAuthorities(targetId),
    enabled: isAddOpen && hasAuthorityCatalog,
    retry: false,
  });
  const knownAuthorities = [...new Set([
    ...(authorityQuery.data?.authorities ?? []),
    ...users.flatMap((user) => user.authorities),
    ...authorities,
  ])].sort((left, right) => left.localeCompare(right));
  const authorityItems = knownAuthorities.map((authority) => ({ id: authority, label: authority }));
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const visibleUsers = normalizedSearch
    ? users.filter((user) =>
        [user.name, user.group ?? "", ...user.authorities]
          .join(" ")
          .toLocaleLowerCase()
          .includes(normalizedSearch),
      )
    : users;

  const pendingRef = useRef<PendingDeviceUserWrite | null>(null);
  const nonceRef = useRef(0);

  const clearForm = useCallback(() => {
    setName("");
    setPassword("");
    setGroup("");
    setAuthorities([]);
    setCustomAuthority("");
    setFormError("");
  }, [setName, setPassword, setGroup, setAuthorities, setCustomAuthority, setFormError]);

  const refetchUsers = useCallback(() => {
    // Fire-and-forget: refetch errors surface through the query's own error
    // state, so a rejected invalidation here has nothing extra to report.
    queryClient
      .invalidateQueries({ queryKey: ["device", targetId, "users"] })
      .catch(() => undefined);
  }, [queryClient, targetId]);

  const onApplied = useCallback(() => {
    if (pendingRef.current?.kind === "create") {
      clearForm();
      setIsAddOpen(false);
    }
  }, [clearForm, setIsAddOpen]);

  const onWritesDisabled = useCallback(() => setWritesDisabled(true), []);

  const openPreview = (next: PendingDeviceUserWrite) => {
    pendingRef.current = next;
    setPending(next);
  };
  // A fresh id per action so repeating an identical write re-previews.
  const nextNonce = () => (nonceRef.current += 1);

  const startAdd = () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t("deviceDashboard.nameRequired", "A login name is required."));
      return;
    }
    setFormError("");
    const user: DeviceNewUser = {
      name: trimmedName,
      ...(password ? { password } : {}),
      ...(group.trim() ? { group: group.trim() } : {}),
      ...(authorities.length > 0 ? { authorities } : {}),
    };
    openPreview({
      kind: "create",
      title: t("deviceDashboard.addTitle", "Add device user"),
      nonce: nextNonce(),
      users: [user],
    });
  };

  const startRemove = (login: string) => {
    openPreview({
      kind: "delete",
      title: t("deviceDashboard.removeTitle", "Remove {{name}}", { name: login }),
      nonce: nextNonce(),
      usernames: [login],
    });
  };

  return (
    <div className="@container/users space-y-3">
      {(canCreate || canUpdate || canDelete) && writesDisabled && <WritesDisabledBanner />}

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          value={search}
          onValueChange={setSearch}
          placeholder={t("deviceDashboard.searchUsers")}
          containerClassName="flex-[1_1_18rem] @2xl/users:max-w-sm"
        />
        <span className="text-xs text-muted-foreground">
          {t("deviceDashboard.userCount", { count: users.length })}
        </span>
        {canCreate && (
          <Button
            ref={addUserButton}
            type="button"
            className="@2xl/users:ml-auto"
            disabled={writesDisabled || pendingWrites > 0}
            onClick={() => setIsAddOpen(true)}
          >
            <UserPlus />
            {t("deviceDashboard.addUser", "Add user")}
          </Button>
        )}
      </div>

      {visibleUsers.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {users.length === 0
            ? t("deviceDashboard.noUsers", "No user accounts reported.")
            : t("deviceDashboard.noUsersFound", "No users match your search.")}
        </p>
      ) : (
          <table className="w-full text-left text-sm @max-lg/users:block">
            <thead className="@max-lg/users:sr-only">
              <tr className="border-b border-border text-xs text-muted-foreground">
                <th className="py-1.5 pr-3 font-medium">{t("deviceDashboard.userName", "Name")}</th>
                <th className="py-1.5 pr-3 font-medium">{t("deviceDashboard.userGroup", "Group")}</th>
                <th className="py-1.5 font-medium">
                  {t("deviceDashboard.userAuthorities", "Authorities")}
                </th>
                {(canUpdate || canDelete) && (
                  <th className="w-16 py-1.5">
                    <span className="sr-only">{t("actions")}</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody className="@max-lg/users:block">
              {visibleUsers.map((user) => (
                <UserRow
                  key={user.name}
                  user={user}
                  canUpdate={canUpdate}
                  canDelete={canDelete}
                  writesDisabled={writesDisabled || pendingWrites > 0}
                  onEdit={(invoker) => { rowInvoker.current = invoker; setEditingUser(user); }}
                  onRemove={(invoker) => { rowInvoker.current = invoker; startRemove(user.name); }}
                />
              ))}
            </tbody>
          </table>
      )}

      {canCreate && (
        <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
          <DialogContent
            className="sm:max-w-xl"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              addUserButton.current?.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("deviceDashboard.addUser", "Add user")}</DialogTitle>
              <DialogDescription>
                {t(
                  "deviceDashboard.addUserDescription",
                  "Choose the account details and device authorities, then preview the change before applying it.",
                )}
              </DialogDescription>
            </DialogHeader>
            <AddUserForm
              name={name}
              password={password}
              group={group}
              authorities={authorities}
              authorityItems={authorityItems}
              customAuthority={customAuthority}
              error={formError}
              disabled={writesDisabled || pendingWrites > 0}
              onNameChange={(value) => {
                setName(value);
                setFormError("");
              }}
              onPasswordChange={setPassword}
              onGroupChange={setGroup}
              onAuthoritiesChange={setAuthorities}
              onCustomAuthorityChange={setCustomAuthority}
              onAddCustomAuthority={() => {
                const token = customAuthority.trim();
                if (!token || authorities.includes(token)) return;
                setAuthorities([...authorities, token]);
                setCustomAuthority("");
              }}
              onSubmit={startAdd}
            />
          </DialogContent>
        </Dialog>
      )}

      {editingUser && (
        <DeviceUserEditDialog
          key={`${targetId}:${editingUser.name}`}
          targetId={targetId}
          user={editingUser}
          authorityOptions={knownAuthorities}
          onClose={() => setEditingUser(null)}
          onReturnFocus={() => { rowInvoker.current?.focus(); rowInvoker.current = null; }}
          onApplied={refetchUsers}
        />
      )}
      <DeviceUserWriteDialog
        pending={pending}
        targetId={targetId}
        onClose={() => { pendingRef.current = null; setPending(null); }}
        onApplied={onApplied}
        onWritesDisabled={onWritesDisabled}
        onReturnFocus={() => { const invoker = rowInvoker.current; rowInvoker.current = null; if (!invoker?.isConnected) return false; invoker.focus(); return true; }}
      />
    </div>
  );
};

const UserRow = ({
  user,
  canUpdate,
  canDelete,
  writesDisabled,
  onEdit,
  onRemove,
}: {
  user: DeviceUser;
  canUpdate: boolean;
  canDelete: boolean;
  writesDisabled: boolean;
  onEdit: (invoker: HTMLButtonElement | null) => void;
  onRemove: (invoker: HTMLButtonElement | null) => void;
}) => {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <tr className="group border-b border-border align-top last:border-0 @max-lg/users:grid @max-lg/users:grid-cols-[minmax(0,1fr)_auto] @max-lg/users:items-center @max-lg/users:gap-1 @max-lg/users:py-2">
      <td className="font-medium @lg/users:py-2 @lg/users:pr-3">{user.name}</td>
      <td className="col-span-full @lg/users:py-2 @lg/users:pr-3">
        <span aria-hidden className="text-xs text-muted-foreground @lg/users:hidden">{t("deviceDashboard.userGroup")}: </span>
        {user.group?.trim() || "—"}
      </td>
      <td className="col-span-full @lg/users:max-w-[32rem] @lg/users:py-2">
        <span aria-hidden className="text-xs text-muted-foreground @lg/users:hidden">{t("deviceDashboard.userAuthorities")}: </span>
        {user.authorities.join(", ") || "—"}
      </td>
      {(canUpdate || canDelete) && (
        <td className="col-start-2 row-start-1 text-right @lg/users:py-2">
          <RowActions ref={triggerRef} label={`${t("actions")}: ${user.name}`} disabled={writesDisabled}>
            {canUpdate && (
              <DropdownMenuItem
                onSelect={() => onEdit(triggerRef.current)}
              >
                <Pencil className="h-3.5 w-3.5" />
                {t("deviceDashboard.editUser", "Edit {{name}}", { name: user.name })}
              </DropdownMenuItem>
            )}
            {canDelete && (
              <DropdownMenuItem data-variant="destructive"
                onSelect={() => onRemove(triggerRef.current)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t("deviceDashboard.removeUser", "Remove {{name}}", { name: user.name })}
              </DropdownMenuItem>
            )}
          </RowActions>
        </td>
      )}
    </tr>
  );
};

interface AddUserFormProps {
  name: string;
  password: string;
  group: string;
  authorities: string[];
  authorityItems: Array<{ id: string; label: string }>;
  customAuthority: string;
  error: string;
  disabled: boolean;
  onNameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onGroupChange: (value: string) => void;
  onAuthoritiesChange: (value: string[]) => void;
  onCustomAuthorityChange: (value: string) => void;
  onAddCustomAuthority: () => void;
  onSubmit: () => void;
}

const AddUserForm = ({
  name,
  password,
  group,
  authorities,
  authorityItems,
  customAuthority,
  error,
  disabled,
  onNameChange,
  onPasswordChange,
  onGroupChange,
  onAuthoritiesChange,
  onCustomAuthorityChange,
  onAddCustomAuthority,
  onSubmit,
}: AddUserFormProps) => {
  const { t } = useTranslation();
  return (
    <form
      className="@container/account min-w-0 space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <FormGrid className="grid-cols-1 gap-3 @md/account:grid-cols-2">
        <FormField label={t("deviceDashboard.userName", "Name")} htmlFor="device-user-name" required>
          <Input
            id="device-user-name"
            value={name}
            disabled={disabled}
            aria-invalid={error ? true : undefined}
            onChange={(event) => onNameChange(event.target.value)}
          />
        </FormField>
        <FormField label={t("deviceDashboard.userPassword", "Password")} htmlFor="device-user-password">
          <Input
            id="device-user-password"
            type="password"
            autoComplete="new-password"
            value={password}
            disabled={disabled}
            onChange={(event) => onPasswordChange(event.target.value)}
          />
        </FormField>
        <FormField label={t("deviceDashboard.userGroup", "Group")} htmlFor="device-user-group">
          <Input
            id="device-user-group"
            value={group}
            disabled={disabled}
            onChange={(event) => onGroupChange(event.target.value)}
          />
        </FormField>
        <FormField group label={t("deviceDashboard.userAuthorities", "Authorities")} className="col-span-full">
          <MultiSelect
            items={authorityItems}
            value={authorities}
            onValueChange={onAuthoritiesChange}
            disabled={disabled}
            aria-label={t("deviceDashboard.userAuthorities", "Authorities")}
            placeholder={t("deviceDashboard.selectAuthorities", "Select authorities")}
            searchPlaceholder={t("deviceDashboard.searchAuthorities", "Search authorities")}
            emptyText={t("deviceDashboard.noAuthorities", "No authority tokens found")}
          />
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-[1_1_15rem] flex-col gap-1 text-sm">
              {t("deviceDashboard.customAuthority")}
              <Input
                value={customAuthority}
                disabled={disabled}
                onChange={(event) => onCustomAuthorityChange(event.target.value)}
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || !customAuthority.trim()}
              onClick={onAddCustomAuthority}
            >
              {t("add", "Add")}
            </Button>
          </div>
        </FormField>
      </FormGrid>
      {error ? (
        <p role="alert" className="text-xs text-destructive">{error}</p>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t(
            "deviceDashboard.authoritiesHint",
            "Choose tokens reported by the device. Add a custom token only when you know its exact value.",
          )}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={disabled}>
          {t("deviceDashboard.previewChanges", "Preview changes")}
        </Button>
      </div>
    </form>
  );
};

export default DeviceUserSection;
