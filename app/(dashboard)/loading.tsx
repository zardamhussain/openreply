export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="panel rounded h-24" />
      <div className="panel rounded h-64" />
    </div>
  );
}
