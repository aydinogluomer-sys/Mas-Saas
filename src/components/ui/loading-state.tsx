export function ModuleLoading({
  kind = "chart",
  label = "Sayfa yükleniyor",
}: {
  kind?: "chart" | "table" | "form";
  label?: string;
}) {
  return (
    <section
      className="module-loading"
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-label={label}
      data-testid="module-loading"
    >
      <span className="sr-only">{label}</span>
      <div className="loading-alert skeleton-block" aria-hidden="true" />
      <div className="loading-kpis" aria-hidden="true">
        {Array.from({ length: 4 }, (_, index) => (
          <div className="skeleton-card" key={index}>
            <i />
            <b />
          </div>
        ))}
      </div>
      {kind === "chart" && (
        <div className="skeleton-chart" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
        </div>
      )}
      {kind === "table" && (
        <div className="skeleton-table" aria-hidden="true">
          {Array.from({ length: 6 }, (_, index) => (
            <i key={index} />
          ))}
        </div>
      )}
      {kind === "form" && (
        <div className="skeleton-form" aria-hidden="true">
          {Array.from({ length: 6 }, (_, index) => (
            <i key={index} />
          ))}
        </div>
      )}
    </section>
  );
}
