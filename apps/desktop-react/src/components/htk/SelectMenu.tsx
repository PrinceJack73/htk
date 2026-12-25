import type { ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { cn } from '@/lib/utils';

export interface SelectMenuOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectMenuProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectMenuOption[];
  disabled?: boolean;
  className?: string;
  menuClassName?: string;
  itemClassName?: string;
  ariaLabel?: string;
  placeholder?: string;
  trailing?: ReactNode;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'bottom';
  sideOffset?: number;
}

/** App-sized trigger over BeUI's DropdownMenu, preserving native select sizing. */
export function SelectMenu({
  value,
  onChange,
  options,
  disabled,
  className,
  menuClassName,
  itemClassName,
  ariaLabel,
  placeholder,
  trailing,
  align = 'start',
  side = 'bottom',
  sideOffset = 6,
}: SelectMenuProps) {
  const selected = options.find((option) => option.value === value);
  const longestLabel = options.reduce(
    (longest, option) => (option.label.length > longest.length ? option.label : longest),
    '',
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={disabled}>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          className={cn(
            'group grid h-7 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] py-0 pl-1.5 pr-1 text-left text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)] disabled:cursor-default disabled:opacity-50',
            className,
          )}
        >
          <span className="col-start-1 row-start-1 min-w-0 truncate">
            {selected?.label ?? placeholder ?? value}
          </span>
          <span
            aria-hidden="true"
            className="invisible col-start-1 row-start-1 min-w-0 truncate"
          >
            {longestLabel}
          </span>
          {trailing ?? (
            <ChevronDown
              size={12}
              aria-hidden="true"
              className="col-start-2 row-start-1 shrink-0 text-[var(--htk-text-tertiary)] transition-transform duration-200 group-data-[state=open]:rotate-180"
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        side={side}
        sideOffset={sideOffset}
        className={cn(
          'max-h-[min(320px,60vh)] w-max min-w-[160px] max-w-[min(420px,calc(100vw-24px))] overflow-auto',
          menuClassName,
        )}
      >
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              closeOnSelect
              textValue={option.label}
              className={cn('text-[12px]', itemClassName)}
            >
              <span className="min-w-0 flex-1 truncate">{option.label}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
