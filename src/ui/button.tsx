import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { cn } from "../lib/utils.ts";

export const buttonVariants = cva(
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60",
  {
    variants: {
      variant: {
        primary: "bg-accent text-white hover:bg-accent-hover no-underline hover:no-underline",
        outline: "border border-line bg-white text-accent hover:bg-indigo-50 no-underline hover:no-underline",
        ghost: "px-3 text-subtle hover:bg-slate-100 hover:text-ink",
      },
      block: { true: "w-full", false: "" },
    },
    defaultVariants: { variant: "primary", block: false },
  },
);

export type ButtonStyleProps = VariantProps<typeof buttonVariants>;

export function Button({ className, variant, block, type = "button", ...props }: ComponentProps<"button"> & ButtonStyleProps) {
  return <button type={type} className={cn(buttonVariants({ variant, block }), className)} {...props} />;
}
