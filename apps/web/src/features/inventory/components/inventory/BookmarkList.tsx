import { useRef } from "react";
import { Link, useLocation } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import PageState from "@/shared/ui-shared/PageState";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import {
  deleteInventoryBookmark,
  INVENTORY_BOOKMARKS_KEY,
  listInventoryBookmarks,
} from "@/features/inventory/bookmarks";
import {
  inventoryResourceDetailHref,
  isInventoryEntityKey,
} from "@/features/inventory/resourceLinks";

export default function BookmarkList() {
  const { t } = useTranslation();
  const location = useLocation();
  const queryClient = useQueryClient();
  const removeTrigger = useRef<HTMLButtonElement>(null);

  const returnTo = `${location.pathname}${location.search}${location.hash}`;

  const bookmarksQuery = useQuery({
    queryKey: INVENTORY_BOOKMARKS_KEY,
    queryFn: ({ signal }) => listInventoryBookmarks(signal),
  });

  const removeMutation = useMutation({
    mutationFn: ({ objectType, objectId }: { objectType: string; objectId: string }) =>
      deleteInventoryBookmark(objectType, objectId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: INVENTORY_BOOKMARKS_KEY });
    },
  });

  if (bookmarksQuery.isPending) return <PageState kind="loading" />;
  if (bookmarksQuery.isError) return (
    <PageState kind="error" title={t("inventory.bookmarks.loadError")}
      action={<Button variant="outline" loading={bookmarksQuery.isFetching} onClick={() => void bookmarksQuery.refetch()}>{t("retry")}</Button>} />
  );
  const { items } = bookmarksQuery.data;
  if (!items.length) return <p role="status" className="text-sm text-muted-foreground">{t("inventory.bookmarks.empty")}</p>;

  return (
    <ul className="flex min-w-0 flex-col gap-2 text-sm">
      {items.map(item => {
        const href = isInventoryEntityKey(item.entity_key)
          ? inventoryResourceDetailHref(item.entity_key, item.object_id, returnTo)
          : null;
        const failed = removeMutation.isError && removeMutation.variables.objectId === item.object_id
          && removeMutation.variables.objectType === item.object_type;
        return (
          <li key={`${item.object_type}:${item.object_id}`} className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              {href ? (
                <Link to={href} className="flex min-h-[44px] items-center font-medium underline underline-offset-2">
                  {item.label}
                </Link>
              ) : <span className="font-medium">{item.label}</span>}
              <span className="block text-xs text-muted-foreground">
                {t(`inventory.resources.entities.${item.entity_key}.one`, { defaultValue: item.entity_key })}
              </span>
              {failed && <SubmissionAlert trigger={removeTrigger}>{t("inventory.bookmarks.toggleError")}</SubmissionAlert>}
            </div>
            <Button
              type="button" size="icon" variant="ghost"
              aria-label={t("inventory.bookmarks.removeLabel", { name: item.label })}
              disabled={removeMutation.isPending}
              onClick={event => {
                removeTrigger.current = event.currentTarget;
                removeMutation.mutate({ objectType: item.object_type, objectId: item.object_id });
              }}
            >
              <Trash2 className="size-4" aria-hidden />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
