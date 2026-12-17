import { useTranslation } from "react-i18next";
import { cn } from "@/shared/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/shared/ui-primitives/select";
import { Hint } from "@/shared/ui-shared/Hint";
import DeviceLiveView from "@/features/connections/components/connections/DeviceLiveView";
import DeviceSnapshotView from "@/features/connections/components/connections/DeviceSnapshotView";
import type { DeviceChannel } from "./api";
import type { GridLayout, LiveViewSource } from "./liveGridSettings";

/** Grid cells run a reduced stream shape so a 4×4 wall stays within the
 * backend's transcode budget (single view uses the defaults). */
const GRID_STREAM_FPS = 3;
const GRID_STREAM_MAX_WIDTH = 640;
/** Stills mode refreshes grid cells on a slow cadence. */
const GRID_STILLS_INTERVAL_MS = 5000;
const GRID_CELL_KEYS = Array.from({ length: 16 }, (_, index) => `grid-cell-${index + 1}`);

function CctvLiveGrid({
  targetId,
  layout,
  cells,
  source,
  channels,
  onCellChannelChange,
  onFocusChannel,
  className,
  active = true,
}: Readonly<{
  targetId: string;
  layout: GridLayout;
  cells: readonly number[];
  source: LiveViewSource;
  /** Known channels (for the per-cell picker); may be empty. */
  channels: readonly DeviceChannel[];
  onCellChannelChange: (cellIndex: number, channel: number) => void;
  onFocusChannel: (channel: number) => void;
  className?: string;
  /** Host-surface active flag — pauses every cell's stream/poll when the tab is
   * backgrounded (same-window) so it stops starving the connection pool. */
  active?: boolean;
}>) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "grid grid-cols-1 items-start gap-3 @min-[26rem]/camera:grid-cols-2",
        layout >= 3 && "@min-[39rem]/camera:grid-cols-3",
        layout === 4 && "@min-[52rem]/camera:grid-cols-4",
        className,
      )}
    >
      {cells.map((channel, cellIndex) => {
        const selectedChannel = channels.find((item) => item.index === channel && item.enabled !== false);
        const label = selectedChannel?.name?.trim()
          ? `${selectedChannel.index} · ${selectedChannel.name.trim()}`
          : `${t("deviceDashboard.channelShort", "Ch")} ${channel}`;
        return (
          <div key={GRID_CELL_KEYS[cellIndex]} className="min-w-0 space-y-1">
            <Select
              value={selectedChannel ? String(channel) : "0"}
              onValueChange={(value) => onCellChannelChange(cellIndex, Number(value))}
            >
              <SelectTrigger aria-label={`${t("connections.video.gridCellChannel")} ${cellIndex + 1}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="0">{t("connections.video.gridEmpty")}</SelectItem>
                {channels.map((option) => (
                  <SelectItem key={option.index} value={String(option.index)} disabled={option.enabled === false}>
                    {option.name?.trim()
                      ? `${option.index} · ${option.name.trim()}`
                      : `${t("deviceDashboard.channelShort")} ${option.index}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!selectedChannel ? (
              <div className="aspect-video rounded-md bg-muted" />
            ) : (
              <div key={channel} className="relative isolate">
                {source === "stream" ? (
                  <DeviceLiveView
                    targetId={targetId}
                    channel={channel}
                    fps={GRID_STREAM_FPS}
                    maxWidth={GRID_STREAM_MAX_WIDTH}
                    active={active}
                  />
                ) : (
                  <DeviceSnapshotView
                    targetId={targetId}
                    channel={channel}
                    intervalMs={GRID_STILLS_INTERVAL_MS}
                    autoRefreshDefault
                    hideControls
                    active={active}
                  />
                )}
                {/* Keep the zoom button below the viewer's retry controls. */}
                <Hint content={t("connections.video.gridFocusHint")}>
                  <button
                    type="button"
                    className="absolute inset-0 z-0 cursor-zoom-in rounded-md focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={`${t("connections.video.gridFocusHint")}: ${label}`}
                    onClick={() => onFocusChannel(channel)}
                  />
                </Hint>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export default CctvLiveGrid;
