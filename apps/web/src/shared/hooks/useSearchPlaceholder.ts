import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { useTranslation } from "react-i18next";

export function useSearchPlaceholder(ref: Ref<HTMLInputElement>, placeholder?: string, className?: string) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!, []);
  const [compact, setCompact] = useState(false);

  // Measure the content box: a docked panel can be narrow even on a large display.
  useLayoutEffect(() => {
    const field = input.current;
    if (!field || !placeholder || typeof ResizeObserver === "undefined") return;
    const canvas = document.createElement("canvas");
    const measure = () => {
      if (!field.clientWidth) return;
      const context = canvas.getContext("2d");
      if (!context) return;
      const style = getComputedStyle(field);
      const width = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      setCompact(context.measureText(placeholder).width > width - 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [placeholder, className]);
  return { input, hint: placeholder && compact ? t("search") : placeholder };
}
