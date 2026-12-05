import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";

/** A compact T3 select for the Work and Outcomes filters ("All projects", "All agents"). */
export function Filter({
  label,
  value,
  items,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly items: ReadonlyArray<{ value: string; label: string }>;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Select
      modal={false}
      value={value}
      items={items}
      onValueChange={(next) => onChange(typeof next === "string" ? next : "all")}
    >
      <SelectTrigger size="compact" variant="default" className="w-auto min-w-0" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
