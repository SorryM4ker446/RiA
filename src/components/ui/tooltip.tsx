"use client"

import * as React from "react"
import * as TooltipPrimitive from "@radix-ui/react-tooltip"

import { cn } from "@/lib/utils/cn"

const TooltipProvider = TooltipPrimitive.Provider

const Tooltip = TooltipPrimitive.Root

// A foreground panel can consume Escape before Radix's document listener.
// Radix Tooltip 1.x uses this internal event to dismiss open tips through
// their own close handler, including the provider's hover delay and ARIA cleanup.
export function dismissOpenTooltips() {
  document.dispatchEvent(new CustomEvent("tooltip.open"))
}

// Ownership starts before Radix opens. aria-describedby only exists once open,
// and a nested Select or DropdownMenu may set its own data-state.
const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>((props, ref) => (
  <TooltipPrimitive.Trigger {...props} ref={ref} data-tooltip-trigger="" />
))
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      data-tooltip-content=""
      sideOffset={sideOffset}
      className={cn(
        "ui-tooltip-content z-50 overflow-hidden rounded-xl px-3 py-2 text-xs text-popover-foreground origin-[--radix-tooltip-content-transform-origin]",
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider }
