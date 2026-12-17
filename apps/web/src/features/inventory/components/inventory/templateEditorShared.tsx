import { Braces } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/shared/ui-primitives/tooltip";
import type { TokenOption } from "./templateEditorHelp";

/**
 * Insert-assist menu for `{{token}}` fields. Surfaces the available variable
 * keys and `{{steps.<key>.id}}` references so users never hand-type tokens
 * (and never typo them). Calls `onInsert` with the chosen raw token.
 */
export function TokenMenu({
  variableTokens,
  stepTokens,
  onInsert,
  disabled,
  ariaLabel,
}: {
  variableTokens: TokenOption[];
  stepTokens: TokenOption[];
  onInsert: (token: string) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  const { t } = useTranslation();
  const empty = variableTokens.length === 0 && stepTokens.length === 0;

  return (
    <DropdownMenu>
      <Tooltip delayDuration={150}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-9 shrink-0 text-muted-foreground hover:text-primary"
              disabled={disabled || empty}
              aria-label={ariaLabel}
            >
              <Braces className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          {t("inventory.templates.editor.insertToken")}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-64">
        {variableTokens.length > 0 && (
          <>
            <DropdownMenuLabel className="text-xs uppercase tracking-wide text-muted-foreground">
              {t("inventory.templates.editor.tokenVariables")}
            </DropdownMenuLabel>
            {variableTokens.map((option) => (
              <DropdownMenuItem
                key={option.token}
                onSelect={() => onInsert(option.token)}
                className="flex flex-col items-start gap-0.5"
              >
                <span className="font-mono text-xs">{option.token}</span>
                <span className="text-xs text-muted-foreground">
                  {option.label}
                  {option.hint ? ` · ${option.hint}` : ""}
                </span>
              </DropdownMenuItem>
            ))}
          </>
        )}
        {variableTokens.length > 0 && stepTokens.length > 0 && <DropdownMenuSeparator />}
        {stepTokens.length > 0 && (
          <>
            <DropdownMenuLabel className="text-xs uppercase tracking-wide text-muted-foreground">
              {t("inventory.templates.editor.tokenStepRefs")}
            </DropdownMenuLabel>
            {stepTokens.map((option) => (
              <DropdownMenuItem
                key={option.token}
                onSelect={() => onInsert(option.token)}
                className="flex flex-col items-start gap-0.5"
              >
                <span className="font-mono text-xs">{option.token}</span>
                <span className="text-xs text-muted-foreground">{option.label}</span>
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
