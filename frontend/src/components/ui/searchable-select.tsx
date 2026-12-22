import * as React from "react"
import { Check, ChevronsUpDown } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { cn } from "@/lib/utils"

export type SearchableSelectOption = {
  value: string
  label: string
  /** Extra text included in search matching (e.g. country name). */
  keywords?: string
  disabled?: boolean
  description?: React.ReactNode
}

const LIST_CLASS = "cms-scrollbar max-h-[min(16rem,40dvh)]"

const popoverClass =
  "z-[100] overflow-hidden p-0"

const popoverStyle: React.CSSProperties = {
  width: "var(--radix-popover-trigger-width)",
  maxWidth: "calc(100vw - 2rem)",
}

type SharedProps = {
  options: SearchableSelectOption[]
  placeholder?: string
  searchPlaceholder?: string
  emptyLabel?: string
  disabled?: boolean
  className?: string
  triggerClassName?: string
  testId?: string
  id?: string
}

type ButtonRest = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "value" | "onChange" | "children"
>

export type SearchableSelectProps = SharedProps & ButtonRest & {
  value: string
  onChange: (value: string) => void
  /** When set, shows a first option that writes an empty string. */
  noneLabel?: string
}

export const SearchableSelect = React.forwardRef<HTMLButtonElement, SearchableSelectProps>(
  (
    {
      value,
      onChange,
      options,
      placeholder = "Select…",
      searchPlaceholder = "Search…",
      emptyLabel = "No results found.",
      noneLabel,
      disabled,
      className,
      triggerClassName,
      testId,
      id,
      ...rest
    },
    ref,
  ) => {
    const [open, setOpen] = React.useState(false)
    const selected = options.find((option) => option.value === value)
    const isNone = Boolean(noneLabel) && !value
    const display = isNone ? noneLabel : (selected?.label ?? placeholder)

    return (
      <Popover modal open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            ref={ref}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            id={id}
            data-testid={testId}
            className={cn(
              "w-full min-w-0 justify-between overflow-hidden font-normal",
              !selected && "text-muted-foreground",
              triggerClassName,
            )}
            {...rest}
          >
            <span className="min-w-0 flex-1 truncate text-left">{display}</span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className={cn(popoverClass, className)}
          style={popoverStyle}
          align="start"
          sideOffset={4}
          collisionPadding={12}
          onWheel={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <Command className="min-w-0 max-w-full overflow-hidden">
            <CommandInput placeholder={searchPlaceholder} />
            <CommandList className={LIST_CLASS}>
              <CommandEmpty>{emptyLabel}</CommandEmpty>
              <CommandGroup>
                {noneLabel != null && (
                  <CommandItem
                    value={`${noneLabel} none`}
                    onSelect={() => {
                      onChange("")
                      setOpen(false)
                    }}
                  >
                    <Check className={cn("h-4 w-4", isNone ? "opacity-100" : "opacity-0")} />
                    <span className="min-w-0 flex-1 break-words text-muted-foreground">{noneLabel}</span>
                  </CommandItem>
                )}
                {options.map((option) => (
                  <CommandItem
                    key={option.value}
                    value={`${option.label} ${option.keywords ?? ""} ${option.value}`}
                    disabled={option.disabled}
                    onSelect={() => {
                      onChange(option.value)
                      setOpen(false)
                    }}
                    className="min-w-0 items-start"
                  >
                    <Check
                      className={cn("mt-0.5 h-4 w-4", value === option.value ? "opacity-100" : "opacity-0")}
                    />
                    <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug">{option.label}</span>
                    {option.description}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    )
  },
)
SearchableSelect.displayName = "SearchableSelect"

export type SearchableMultiSelectProps = SharedProps & ButtonRest & {
  values: string[]
  onChange: (values: string[]) => void
  selectedSummary?: (count: number) => string
}

export const SearchableMultiSelect = React.forwardRef<HTMLButtonElement, SearchableMultiSelectProps>(
  (
    {
      values,
      onChange,
      options,
      placeholder = "Search and select…",
      searchPlaceholder = "Search…",
      emptyLabel = "No results found.",
      selectedSummary,
      disabled,
      className,
      triggerClassName,
      testId,
      id,
      ...rest
    },
    ref,
  ) => {
    const [open, setOpen] = React.useState(false)
    const selectedCount = values.length
    const display = selectedCount === 0
      ? placeholder
      : (selectedSummary?.(selectedCount)
        ?? `${selectedCount} selected`)

    const toggle = (optionValue: string) => {
      onChange(
        values.includes(optionValue)
          ? values.filter((item) => item !== optionValue)
          : [...values, optionValue],
      )
    }

    return (
      <Popover modal open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            ref={ref}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            id={id}
            data-testid={testId}
            className={cn(
              "w-full min-w-0 justify-between overflow-hidden font-normal",
              selectedCount === 0 && "text-muted-foreground",
              triggerClassName,
            )}
            {...rest}
          >
            <span className="min-w-0 flex-1 truncate text-left">{display}</span>
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className={cn(popoverClass, className)}
          style={popoverStyle}
          align="start"
          sideOffset={4}
          collisionPadding={12}
          onWheel={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <Command className="min-w-0 max-w-full overflow-hidden">
            <CommandInput placeholder={searchPlaceholder} />
            <CommandList className={LIST_CLASS}>
              <CommandEmpty>{emptyLabel}</CommandEmpty>
              <CommandGroup>
                {options.map((option) => {
                  const checked = values.includes(option.value)
                  return (
                    <CommandItem
                      key={option.value}
                      value={`${option.label} ${option.keywords ?? ""} ${option.value}`}
                      disabled={option.disabled}
                      onSelect={() => toggle(option.value)}
                      className="min-w-0 items-start"
                    >
                      <Check className={cn("mt-0.5 h-4 w-4", checked ? "opacity-100" : "opacity-0")} />
                      <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug">{option.label}</span>
                      {option.description}
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    )
  },
)
SearchableMultiSelect.displayName = "SearchableMultiSelect"
