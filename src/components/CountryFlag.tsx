import { cn } from "@/lib/utils";
import { getCountryName } from "@/lib/utils/countries";

/**
 * A country's flag, named for screen readers and on hover.
 *
 * Image files rather than emoji: Windows has no flag emoji and shows the two
 * letters instead. They come from the `country-flag-icons` package (MIT).
 */
export function CountryFlag({
  code,
  className,
  decorative = false,
}: {
  code?: string | null;
  className?: string;
  /** Set where the country's name is already written beside the flag. */
  decorative?: boolean;
}) {
  const name = getCountryName(code);
  if (!code || !name) return null;

  return (
    // eslint-disable-next-line @next/next/no-img-element -- tiny static SVGs
    <img
      src={`/flags/${code.trim().toUpperCase()}.svg`}
      alt={decorative ? "" : name}
      title={name}
      width={24}
      height={16}
      loading="lazy"
      className={cn("inline-block h-4 w-6 shrink-0 rounded-[2px]", className)}
    />
  );
}
