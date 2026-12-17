import type { ComponentPropsWithoutRef } from "react";
import SurfaceCard from "./SurfaceCard";

export default function StandalonePage({ children, ...props }: Omit<ComponentPropsWithoutRef<"main">, "className">) {
  return (
    <main {...props} className="flex min-h-full items-center justify-center bg-background px-4 py-6 sm:px-6">
      <SurfaceCard className="flex w-full max-w-sm flex-col gap-4 p-4 sm:p-6">
        {children}
      </SurfaceCard>
    </main>
  );
}
