import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopShellFrame from "./DesktopShellFrame";

afterEach(() => {
  delete window.__TAURI__;
  delete window.__PIPING_DESKTOP__;
  delete window.__PIPING_NATIVE_TITLEBAR__;
  delete document.documentElement.dataset.pipingNativeTitlebar;
  delete document.documentElement.dataset.pipingDesktopShell;
});

describe("desktop shell frame", () => {
  it("runs titlebar commands from the shared menu and returns focus on Escape", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    delete document.documentElement.dataset.pipingNativeTitlebar;
    window.__PIPING_DESKTOP__ = true;
    window.__TAURI__ = { core: { invoke } };
    render(<DesktopShellFrame><p>Workspace</p></DesktopShellFrame>);

    const trigger = screen.getByRole("button", { name: "Piping menu" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const instances = await screen.findByRole("menuitem", { name: "Instances" });
    fireEvent.click(instances);
    expect(invoke).toHaveBeenCalledWith("change_service_address", undefined);
    await waitFor(() => expect(trigger).toHaveFocus());

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByRole("menuitem", { name: "Check for updates" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});
