from fastapi import FastAPI

app = FastAPI(
    title="DocuMind Document Engine",
    version="0.1.0",
    description="Local PDF, OCR and spreadsheet processing service."
)

@app.get("/health")
def health():
    return {"status": "ok", "service": "document-engine", "phase": 1}

@app.get("/")
def root():
    return {"message": "DocuMind document engine is running"}
