/**
 * Stat Card
 *
 * Metric panel with label, value, and an optional related figure.
 */

interface StatCardProps {
  label: string;
  value: string | number;
  note?: string;
}

export default function StatCard({ label, value, note }: StatCardProps) {
  return (
    <div className="panel rounded p-4">
      <p className="text-sm text-muted">{label}</p>
      <p className="text-2xl font-semibold text-foreground mt-1">{value}</p>
      {note && <p className="text-xs text-muted mt-1">{note}</p>}
    </div>
  );
}
