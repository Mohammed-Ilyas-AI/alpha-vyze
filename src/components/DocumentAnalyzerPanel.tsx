import { useRef, useState } from 'react';
import { FileCheck2, FileText, Upload, Send, Loader2 } from 'lucide-react';
import type { AnalyzedDocumentRecord } from '../domain/types';

interface DocumentAnalyzerPanelProps {
  caseId: string;
  documents: AnalyzedDocumentRecord[];
  isReadOnly: boolean;
  onUploadDocument: (file: File) => Promise<void>;
  onAnalyzeSample?: () => Promise<void>;
  onAskQuestion: (docId: string, question: string) => Promise<void>;
}

export function DocumentAnalyzerPanel({
  caseId,
  documents,
  isReadOnly,
  onUploadDocument,
  onAnalyzeSample,
  onAskQuestion,
}: DocumentAnalyzerPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const activeDoc =
    documents.find((d) => d.id === selectedDocId) ?? documents[0] ?? null;

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg(null);
    setUploading(true);
    try {
      await onUploadDocument(file);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to analyze uploaded file.');
    } finally {
      setUploading(false);
    }
  };

  const handleAnalyzeSample = async () => {
    if (!onAnalyzeSample) return;
    setErrorMsg(null);
    setUploading(true);
    try {
      await onAnalyzeSample();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to analyze sample attestation.');
    } finally {
      setUploading(false);
    }
  };

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeDoc || !question.trim()) return;
    setErrorMsg(null);
    setAsking(true);
    try {
      await onAskQuestion(activeDoc.id, question.trim());
      setQuestion('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to answer document question.');
    } finally {
      setAsking(false);
    }
  };

  return (
    <section
      id="inv-evidence"
      aria-label="Forensic Document and File Analyzer"
      className="vyze-card overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-[#E6ECF5]">
        <div>
          <h3 className="font-display text-base font-bold text-[#0F1E46]">
            Forensic Document &amp; File Analyzer
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Upload bank statements, fraud reports, partner attestations, or policy manuals (.pdf, .docx, .xlsx, .pptx) for grounded Gemini analysis and Evidence ID indexing
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.docx,.xlsx,.pptx,.csv,.txt"
            className="hidden"
            onChange={(e) => {
              void handleFile(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          {onAnalyzeSample && (
            <button
              type="button"
              disabled={uploading || isReadOnly}
              onClick={() => void handleAnalyzeSample()}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1D4ED8] border border-[#D4E3FA] rounded-xl whitespace-nowrap shrink-0 transition-colors disabled:opacity-50"
            >
              {uploading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <FileCheck2 className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              Load Sample Attestation
            </button>
          )}
          <button
            type="button"
            disabled={uploading || isReadOnly}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-xl whitespace-nowrap shrink-0 transition-colors disabled:opacity-50"
          >
            {uploading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            {uploading ? 'Analyzing Document...' : 'Upload Evidence File'}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="px-5 py-2.5 bg-rose-50 border-b border-rose-200 text-xs text-rose-700">
          {errorMsg}
        </div>
      )}

      {documents.length === 0 ? (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (!isReadOnly) {
              void handleFile(e.dataTransfer.files?.[0]);
            }
          }}
          className={`m-5 rounded-xl border border-dashed p-8 text-center transition-colors ${
            dragActive
              ? 'border-[#2563EB] bg-[#EFF5FF]'
              : 'border-[#CBD8EC] bg-[#F8FAFF]'
          }`}
        >
          <FileText className="w-6 h-6 text-[#2563EB] mx-auto mb-2.5" aria-hidden="true" />
          <p className="text-sm font-semibold text-[#0F1E46]">
            Drop a forensic document for case {caseId}
          </p>
          <p className="text-xs text-slate-500 mt-1 max-w-lg mx-auto">
            Supports PDF, Word (.docx), Excel (.xlsx), and PowerPoint (.pptx). Server-side Gemini extracts a grounded summary, structured entity table, and attaches an immutable E-DOC evidence citation.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12">
          <div className="lg:col-span-4 border-b lg:border-b-0 lg:border-r border-[#E6ECF5] divide-y divide-[#EEF2F8]">
            {documents.map((doc) => {
              const isSelected = activeDoc?.id === doc.id;
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => setSelectedDocId(doc.id)}
                  className={`w-full text-left px-4 py-3.5 transition-colors ${
                    isSelected ? 'bg-[#EFF5FF]' : 'hover:bg-[#F8FAFF]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-[#2563EB]">
                      {doc.evidenceId}
                    </span>
                    <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                      {Math.max(1, Math.round(doc.sizeBytes / 1024))} KB
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-[#0F1E46] mt-1 truncate">
                    {doc.fileName}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    {doc.uploadedBy} · {doc.modelUsed}
                  </div>
                </button>
              );
            })}
          </div>

          {activeDoc && (
            <div className="lg:col-span-8 p-5 space-y-5 bg-white">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="font-display text-sm font-bold text-[#0F1E46]">
                    {activeDoc.fileName}
                  </h4>
                  <span className="font-mono text-xs font-semibold text-[#2563EB]">
                    {activeDoc.evidenceId} · {activeDoc.modelUsed}
                  </span>
                </div>
                <p className="text-sm text-slate-700 mt-2 leading-relaxed">
                  {activeDoc.summary}
                </p>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-500 mb-2">
                  Grounded Key Findings
                </div>
                <ul className="space-y-1.5 text-xs text-slate-700">
                  {activeDoc.keyPoints.map((pt, idx) => (
                    <li key={idx} className="leading-relaxed">
                      {idx + 1}. {pt}
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                <div className="text-xs font-semibold text-slate-500 mb-2">
                  Extracted Structured Entities ({activeDoc.extractedEntities.length})
                </div>
                <div className="overflow-x-auto border border-[#E6ECF5] rounded-xl">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-[#E6ECF5] bg-[#F8FAFF] text-slate-500">
                        <th className="py-2 px-3 font-semibold">Type</th>
                        <th className="py-2 px-3 font-semibold">Value</th>
                        <th className="py-2 px-3 font-semibold">Context</th>
                        <th className="py-2 px-3 font-semibold">Risk</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EEF2F8]">
                      {activeDoc.extractedEntities.map((ent, idx) => (
                        <tr key={idx}>
                          <td className="py-2 px-3 text-slate-500">{ent.entityType}</td>
                          <td className="py-2 px-3 font-mono font-medium text-[#0F1E46]">{ent.value}</td>
                          <td className="py-2 px-3 text-slate-700">{ent.context}</td>
                          <td
                            className={`py-2 px-3 font-mono font-semibold ${
                              ent.riskFlag === 'HIGH'
                                ? 'text-rose-600'
                                : ent.riskFlag === 'WATCH'
                                  ? 'text-amber-600'
                                  : 'text-emerald-600'
                            }`}
                          >
                            {ent.riskFlag}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="border-t border-[#E6ECF5] pt-4">
                <div className="text-xs font-semibold text-slate-500 mb-2.5">
                  Ask Grounded Questions About This File
                </div>

                {activeDoc.qaHistory.length > 0 && (
                  <div className="space-y-3 mb-3">
                    {activeDoc.qaHistory.map((item, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl bg-[#F8FAFF] border border-[#E6ECF5] p-3 space-y-1.5"
                      >
                        <div className="text-xs font-semibold text-[#0F1E46]">
                          Q: {item.question}
                        </div>
                        <div className="text-xs text-slate-700 leading-relaxed">
                          {item.answer}
                        </div>
                        <div className="font-mono text-[11px] font-medium text-[#2563EB]">
                          Grounded in: {item.groundedCitations.join(' · ')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <form onSubmit={handleAsk} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder="Ask about amounts, dates, counterparties, or policy clauses in this file..."
                    className="flex-1 bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#2563EB]"
                  />
                  <button
                    type="submit"
                    disabled={asking || !question.trim()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-xl whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    {asking ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Send className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    Ask
                  </button>
                </form>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
