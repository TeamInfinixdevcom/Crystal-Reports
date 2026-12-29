"use client";

import Link from "next/link";

export default function PdfExpedient() {
  return (
    <section className="mt-6">
      <div className="flex flex-col gap-6 rounded-[24px] border-2 border-[#9ec4d4] bg-[#eaf5f9] p-6 shadow-[0_8px_22px_rgba(15,23,42,0.08)] sm:flex-row sm:items-center sm:justify-between sm:p-7">

        <div className="flex items-center gap-5">
          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-[#c9e7f1] text-2xl shadow-sm">
            📄
          </div>

          <div>
            <h2 className="font-semibold">
              ¿Necesitás enviar tu expediente?
            </h2>

            <p className="mt-1 max-w-xl text-sm text-[#53616b]">
              Generá tu expediente mensual en un solo PDF
              listo para impresión o respaldo.
            </p>
          </div>
        </div>

        <Link
          href="/reportes"
          className="shrink-0 rounded-xl border-2 border-[#28566b] bg-[#28566b] px-5 py-3 text-center text-sm font-bold text-white shadow-sm transition-all hover:bg-[#34718b] active:scale-95"
        >
          Ir a Reportes
        </Link>

      </div>
    </section>
  );
}
