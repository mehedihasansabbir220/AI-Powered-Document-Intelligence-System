export default function HomePage() {
  return (
    <main style={{ maxWidth: 960, margin: "64px auto", padding: 24 }}>
      <p style={{ color: "#52627a", fontWeight: 700 }}>DOCUMENT INTELLIGENCE PLATFORM</p>
      <h1 style={{ fontSize: 42, marginBottom: 8 }}>DocuMind AI</h1>
      <p style={{ color: "#52627a", lineHeight: 1.7 }}>
        Phase 1 foundation is running. Document upload, extraction, validation,
        reconciliation and search will be implemented in subsequent phases.
      </p>
      <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: 16, marginTop: 32 }}>
        {["Document ingestion", "AI extraction", "Financial validation", "Document search"].map((item) => (
          <div key={item} style={{ background: "white", border: "1px solid #e3e8ef", borderRadius: 12, padding: 20 }}>
            <strong>{item}</strong>
            <p style={{ color: "#718096", fontSize: 13 }}>Planned module</p>
          </div>
        ))}
      </section>
    </main>
  );
}
