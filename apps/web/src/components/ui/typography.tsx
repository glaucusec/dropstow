import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const typography = cva("", {
  variants: {
    variant: {
      page: "break-words text-2xl font-semibold leading-tight tracking-tight sm:text-[1.75rem]",
      display: "text-balance text-4xl font-bold leading-[1.05] tracking-tight sm:text-5xl",
      section: "text-xl font-semibold tracking-tight",
      body: "text-sm leading-relaxed",
      muted: "text-sm leading-relaxed text-muted-foreground",
      value: "text-2xl font-semibold tracking-tight tabular-nums",
    },
  },
  defaultVariants: { variant: "body" },
});

type TextTag = "h1" | "h2" | "h3" | "p" | "span";

export function Typography({
  as: Tag = "p",
  variant,
  className,
  ...props
}: ComponentProps<"p"> & VariantProps<typeof typography> & { as?: TextTag }) {
  return <Tag className={cn(typography({ variant }), className)} {...props} />;
}
