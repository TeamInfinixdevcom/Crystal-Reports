"use client";

import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { onAuthStateChanged } from "firebase/auth";
import {
  collection,
  getDocs,
  Timestamp,
} from "firebase/firestore";
import {
  getFunctions,
  httpsCallable,
} from "firebase/functions";

import { auth, db } from "../../lib/firebase";
import { signOutUser } from "../../lib/auth";
import DesktopNav from "../../components/navigation/DesktopNav";
import MobileNav from "../../components/navigation/MobileNav";

type Invoice = {
  id: string;
  fileName?: string;
  provider?: string | null;
  category?: string | null;
  invoiceDate?: string | null;
  tripDate?: string | null;
  amount?: number | null;
  storagePath?: string | null;
  fileType?: string | null;
  uploadedAt?: Timestamp | null;
};

type Report = {
  id: string;
  reportType?: "pdf" | "excel" | null;
  year?: number | null;
  month?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  invoiceCount?: number | null;
  totalAmount?: number | null;
  pageCount?: number | null;
  storagePath?: string | null;
  generatedAt?: Timestamp | null;
};

const MONTHS = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

function formatInvoiceDate(
  value?: string | null,
) {
  if (!value) {
    return "Sin fecha";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return date.toLocaleDateString("es-CR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

function formatUploadedAt(
  value?: Timestamp | null,
) {
  if (!value) {
    return "Sin fecha de subida";
  }

  const date = value.toDate();

  return date.toLocaleString("es-CR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function invoiceChronologicalValue(
  invoice: Invoice,
) {
  const dateValue =
    invoice.tripDate ?? invoice.invoiceDate;

  if (!dateValue) {
    return Number.POSITIVE_INFINITY;
  }

  const time = new Date(dateValue).getTime();

  return Number.isNaN(time)
    ? Number.POSITIVE_INFINITY
    : time;
}

function sortInvoicesChronologically(
  invoices: Invoice[],
) {
  return [...invoices].sort(
    (a, b) =>
      invoiceChronologicalValue(b) -
      invoiceChronologicalValue(a),
  );
}

function formatGeneratedAt(
  value?: Timestamp | null,
) {
  if (!value) {
    return "Sin fecha";
  }

  const date = value.toDate();

  return date.toLocaleString("es-CR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ReportesPage() {
  const [invoices, setInvoices] =
    useState<Invoice[]>([]);

  const [reports, setReports] =
    useState<Report[]>([]);

  const [loading, setLoading] =
    useState(true);

  const [generating, setGenerating] =
    useState(false);

  const [generatingExcel, setGeneratingExcel] =
    useState(false);

  const [openingReport, setOpeningReport] =
    useState<string | null>(null);

  const [error, setError] =
    useState<string | null>(null);

  const [selectedMonth, setSelectedMonth] =
    useState(() => {
      const now = new Date();

      return `${now.getFullYear()}-${String(
        now.getMonth() + 1,
      ).padStart(2, "0")}`;
    });

  /*
   * ==========================================
   * RANGO DE FECHAS (NUEVA FUNCIONALIDAD)
   * ==========================================
   */

  const [rangeStartDate, setRangeStartDate] =
    useState("");

  const [rangeEndDate, setRangeEndDate] =
    useState("");

  const [rangeMode, setRangeMode] =
    useState(false);

  /*
   * ==========================================
   * FILTRO DEL HISTORIAL
   * ==========================================
   */

  const [reportDateFilter, setReportDateFilter] =
    useState("");

  /*
   * ==========================================
   * PAGINACIÓN
   * ==========================================
   */

  const [currentPage, setCurrentPage] =
    useState(1);

  const itemsPerPage = 10;

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(
      auth,
      async (user) => {
        if (!user) {
          setInvoices([]);
          setReports([]);
          setLoading(false);
          return;
        }

        try {
          /*
           * ==========================================
           * FACTURAS
           * ==========================================
           */

          const invoicesRef = collection(
            db,
            "users",
            user.uid,
            "invoices",
          );

          const invoicesSnapshot =
            await getDocs(invoicesRef);

          const loadedInvoices: Invoice[] =
            invoicesSnapshot.docs.map(
              (invoiceDoc) => ({
                id: invoiceDoc.id,
                ...(invoiceDoc.data() as Omit<
                  Invoice,
                  "id"
                >),
              }),
            );

          setInvoices(
            loadedInvoices,
          );

          /*
           * ==========================================
           * EXPEDIENTES GENERADOS
           * ==========================================
           *
           * Cada PDF generado por
           * generateMonthlyReport crea un
           * documento independiente en:
           *
           * users/{uid}/reports/{reportId}
           */

          const reportsRef = collection(
            db,
            "users",
            user.uid,
            "reports",
          );

          const reportsSnapshot =
            await getDocs(reportsRef);

          const loadedReports: Report[] =
            reportsSnapshot.docs.map(
              (reportDoc) => ({
                id: reportDoc.id,
                ...(reportDoc.data() as Omit<
                  Report,
                  "id"
                >),
              }),
            );

          loadedReports.sort((a, b) => {
            const dateA =
              a.generatedAt?.toMillis() ?? 0;

            const dateB =
              b.generatedAt?.toMillis() ?? 0;

            return dateB - dateA;
          });

          setReports(
            loadedReports,
          );
        } catch (err) {
          console.error(
            "ERROR CARGANDO REPORTES:",
            err,
          );

          setError(
            "No pudimos cargar los reportes.",
          );
        } finally {
          setLoading(false);
        }
      },
    );

    return unsubscribe;
  }, []);

  /*
   * ==========================================
   * DATOS MENSUALES
   * ==========================================
   *
   * El mes del reporte se determina por
   * uploadedAt de las facturas.
   */

  const monthlyData = useMemo(() => {
    const now = new Date();

    return Array.from(
      { length: 12 },
      (_, index) => {
        const date = new Date(
          now.getFullYear(),
          now.getMonth() -
            (11 - index),
          1,
        );

        const year =
          date.getFullYear();

        const month =
          date.getMonth() + 1;

        const key = `${year}-${String(
          month,
        ).padStart(2, "0")}`;

        const monthInvoices =
          invoices.filter(
            (invoice) => {
              if (!invoice.uploadedAt) {
                return false;
              }

              const uploadedDate =
                invoice.uploadedAt.toDate();

              return (
                uploadedDate.getFullYear() ===
                  year &&
                uploadedDate.getMonth() + 1 ===
                  month
              );
            },
          );

        const amount =
          monthInvoices.reduce(
            (total, invoice) =>
              total +
              (typeof invoice.amount ===
              "number"
                ? invoice.amount
                : 0),
            0,
          );

        return {
          key,
          label: `${MONTHS[month - 1]} ${year}`,
          shortLabel:
            MONTHS[month - 1].slice(
              0,
              3,
            ),
          amount,
          documents:
            monthInvoices.length,
        };
      },
    );
  }, [invoices]);

  /*
   * ==========================================
   * FACTURAS DEL PERÍODO SELECCIONADO
   * ==========================================
   */

  const selectedInvoices =
    useMemo(() => {
      if (rangeMode) {
        /*
         * Modo rango: filtrar por fecha real del viaje/factura.
         * Las fechas son inclusivas: 5 a 10 incluye ambos días.
         */

        if (
          !rangeStartDate ||
          !rangeEndDate
        ) {
          return [];
        }

        return sortInvoicesChronologically(
          invoices.filter(
            (invoice) => {
            const invoiceDate =
              invoice.tripDate ?? invoice.invoiceDate;

            if (!invoiceDate) {
              return false;
            }

            return (
              invoiceDate.slice(0, 10) >=
                rangeStartDate &&
              invoiceDate.slice(0, 10) <=
                rangeEndDate
            );
            },
          ),
        );
      }

      /*
       * Modo mes: filtrar por uploadedAt
       */

      return sortInvoicesChronologically(
        invoices.filter(
          (invoice) => {
          if (!invoice.uploadedAt) {
            return false;
          }

          const uploadedDate =
            invoice.uploadedAt.toDate();

          const key = `${uploadedDate.getFullYear()}-${String(
            uploadedDate.getMonth() + 1,
          ).padStart(2, "0")}`;

          return key === selectedMonth;
          },
        ),
      );
    }, [
      invoices,
      selectedMonth,
      rangeMode,
      rangeStartDate,
      rangeEndDate,
    ]);

  /*
   * ==========================================
   * TOTAL DEL PERÍODO
   * ==========================================
   */

  const selectedTotal =
    selectedInvoices.reduce(
      (total, invoice) =>
        total +
        (typeof invoice.amount ===
        "number"
          ? invoice.amount
          : 0),
      0,
    );

  const maxAmount = Math.max(
    ...monthlyData.map(
      (month) => month.amount,
    ),
    1,
  );

  /*
   * ==========================================
   * FILTRAR HISTORIAL DE EXPEDIENTES
   * ==========================================
   *
   * El filtro es por fecha de generación.
   */

  const filteredReports =
    useMemo(() => {
      if (!reportDateFilter) {
        return reports;
      }

      return reports.filter(
        (report) => {
          if (!report.generatedAt) {
            return false;
          }

          const generatedDate =
            report.generatedAt.toDate();

          const year =
            generatedDate.getFullYear();

          const month = String(
            generatedDate.getMonth() + 1,
          ).padStart(2, "0");

          const day = String(
            generatedDate.getDate(),
          ).padStart(2, "0");

          const generatedKey =
            `${year}-${month}-${day}`;

          return (
            generatedKey ===
            reportDateFilter
          );
        },
      );
    }, [
      reports,
      reportDateFilter,
    ]);

  /*
   * ==========================================
   * PAGINACIÓN DE EXPEDIENTES
   * ==========================================
   */

  const totalPages =
    Math.max(
      1,
      Math.ceil(
        filteredReports.length /
          itemsPerPage,
      ),
    );

  const safeCurrentPage =
    Math.min(
      currentPage,
      totalPages,
    );

  const startIndex =
    (safeCurrentPage - 1) *
    itemsPerPage;

  const endIndex =
    Math.min(
      startIndex +
        itemsPerPage,
      filteredReports.length,
    );

  const visibleReports =
    filteredReports.slice(
      startIndex,
      endIndex,
    );

  /*
   * ==========================================
   * GENERAR EXPEDIENTE
   * ==========================================
   */

  const handleGenerateReport =
    async () => {
      if (generating) {
        return;
      }

      setGenerating(true);
      setError(null);

      try {
        const functions =
          getFunctions(auth.app);

        if (rangeMode) {
          /*
           * ==========================================
           * MODO RANGO
           * ==========================================
           */

          const generateRangeReport =
            httpsCallable<
              {
                startDate: string;
                endDate: string;
              },
              {
                success: boolean;
                startDate: string;
                endDate: string;
                invoiceCount: number;
                pageCount: number;
                storagePath: string;
                url: string;
              }
            >(
              functions,
              "generateRangeReport",
            );

          const result =
            await generateRangeReport({
              startDate:
                rangeStartDate,
              endDate:
                rangeEndDate,
            });

          const data =
            result.data;

          if (
            !data.success ||
            !data.url
          ) {
            throw new Error(
              "No se pudo generar el expediente.",
            );
          }

          window.open(
            data.url,
            "_blank",
            "noopener,noreferrer",
          );
        } else {
          /*
           * ==========================================
           * MODO MES
           * ==========================================
           */

          const [
            yearString,
            monthString,
          ] = selectedMonth.split(
            "-",
          );

          const year =
            Number(yearString);

          const month =
            Number(monthString);

          const generateMonthlyReport =
            httpsCallable<
              {
                year: number;
                month: number;
              },
              {
                success: boolean;
                year: number;
                month: number;
                invoiceCount: number;
                pageCount: number;
                storagePath: string;
                url: string;
              }
            >(
              functions,
              "generateMonthlyReport",
            );

          const result =
            await generateMonthlyReport({
              year,
              month,
            });

          const data =
            result.data;

          if (
            !data.success ||
            !data.url
          ) {
            throw new Error(
              "No se pudo generar el expediente.",
            );
          }

          window.open(
            data.url,
            "_blank",
            "noopener,noreferrer",
          );
        }

        /*
         * Recargar reportes
         */

        const user =
          auth.currentUser;

        if (user) {
          const reportsRef =
            collection(
              db,
              "users",
              user.uid,
              "reports",
            );

          const reportsSnapshot =
            await getDocs(
              reportsRef,
            );

          const updatedReports: Report[] =
            reportsSnapshot.docs
              .map(
                (reportDoc) => ({
                  id: reportDoc.id,
                  ...(reportDoc.data() as Omit<
                    Report,
                    "id"
                  >),
                }),
              )
              .sort(
                (a, b) => {
                  const dateA =
                    a.generatedAt?.toMillis() ??
                    0;

                  const dateB =
                    b.generatedAt?.toMillis() ??
                    0;

                  return (
                    dateB - dateA
                  );
                },
              );

          setReports(
            updatedReports,
          );
        }
      } catch (err) {
        console.error(
          "ERROR GENERANDO EXPEDIENTE:",
          err,
        );

        const errorMsg =
          err instanceof Error
            ? err.message
            : "No pudimos generar el expediente.";

        setError(errorMsg);
      } finally {
        setGenerating(false);
      }
    };

  const handleGenerateExcel = async () => {
    if (generatingExcel) {
      return;
    }

    setGeneratingExcel(true);
    setError(null);

    try {
      const generateExcelReport = httpsCallable<
        {
          mode: "month" | "range";
          year?: number;
          month?: number;
          startDate?: string;
          endDate?: string;
        },
        {
          success: boolean;
          url: string;
          invoiceCount: number;
          fileName: string;
        }
      >(getFunctions(auth.app), "generateExcelReport");

      const payload = rangeMode
        ? {
            mode: "range" as const,
            startDate: rangeStartDate,
            endDate: rangeEndDate,
          }
        : (() => {
            const [yearString, monthString] =
              selectedMonth.split("-");

            return {
              mode: "month" as const,
              year: Number(yearString),
              month: Number(monthString),
            };
          })();

      const result = await generateExcelReport(payload);

      if (!result.data.success || !result.data.url) {
        throw new Error("No se pudo generar el Excel.");
      }

      window.open(result.data.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      console.error("ERROR GENERANDO EXCEL:", err);
      setError(
        err instanceof Error
          ? err.message
          : "No pudimos generar el archivo Excel.",
      );
    } finally {
      setGeneratingExcel(false);
    }
  };

  /*
   * ==========================================
   * ABRIR EXPEDIENTE
   * ==========================================
   */

  const handleOpenReport =
    async (report: Report) => {
      if (!report.storagePath) {
        setError(
          "Este expediente no tiene un archivo disponible.",
        );

        return;
      }

      try {
        setOpeningReport(
          report.id,
        );

        const functions =
          getFunctions(auth.app);

        const getReportUrl =
          httpsCallable<
            {
              storagePath: string;
            },
            {
              success: boolean;
              url: string;
            }
          >(
            functions,
            "getReportUrl",
          );

        const result =
          await getReportUrl({
            storagePath:
              report.storagePath,
          });

        if (
          !result.data.success ||
          !result.data.url
        ) {
          throw new Error(
            "No se pudo obtener la URL del expediente.",
          );
        }

        window.open(
          result.data.url,
          "_blank",
          "noopener,noreferrer",
        );
      } catch (err) {
        console.error(
          "ERROR ABRIENDO EXPEDIENTE:",
          err,
        );

        setError(
          "No pudimos abrir este expediente.",
        );
      } finally {
        setOpeningReport(
          null,
        );
      }
    };

  return (
    <main className="min-h-screen bg-[#f4f6f8] text-[#1d1d1f]">
      <div className="mx-auto flex min-h-screen max-w-[1440px] flex-col">

        {/* Desktop */}
        <header className="hidden items-center justify-between border-b border-[#cbd5df] bg-white px-8 py-5 shadow-sm lg:flex">

          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#f6f1e9] text-lg">
              <Image
                src="/crystal-reports-logo.png"
                alt="Crystal Reports"
                width={28}
                height={28}
                className="h-7 w-7 object-contain"
              />
            </div>

            <span className="font-semibold tracking-tight">
              Crystal Reports Cloud
            </span>
          </div>

          <DesktopNav active="reportes" />

          <button
            onClick={signOutUser}
            className="rounded-xl border-2 border-[#b8c4cf] bg-white px-4 py-2 text-sm font-semibold text-[#334155] shadow-sm transition hover:border-[#28566b] hover:bg-[#eef5f8]"
          >
            Salir
          </button>

        </header>

        {/* Mobile */}
        <header className="flex items-center justify-between px-5 py-5 lg:hidden">

          <div className="flex items-center gap-3">

            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#f6f1e9] text-lg">
              <Image
                src="/crystal-reports-logo.png"
                alt="Crystal Reports"
                width={32}
                height={32}
                className="h-8 w-8 object-contain"
              />
            </div>

            <span className="text-sm font-semibold">
              Crystal Reports Cloud
            </span>

          </div>

          <button
            onClick={signOutUser}
            className="rounded-xl border-2 border-[#b8c4cf] bg-white px-4 py-2 text-sm font-semibold text-[#334155] shadow-sm"
          >
            Salir
          </button>

        </header>

        {/* Contenido */}
        <div className="flex-1 px-5 pb-28 pt-8 sm:px-8 lg:px-10 xl:px-14 2xl:px-16 lg:pt-12">

          <section>

            <p className="text-sm font-medium text-[#a18d6d]">
              Crystal Reports Cloud
            </p>

            <div className="mt-2 flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">

              <div>

                <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
                  Reportes
                </h1>

                <p className="mt-2 text-[#77736c]">
                  Analizá tus viáticos y prepará tu expediente.
                </p>

              </div>

              {!rangeMode && (
                <select
                  value={selectedMonth}
                  onChange={(event) =>
                    setSelectedMonth(
                      event.target.value,
                    )
                  }
                  className="rounded-xl border-2 border-[#aebdca] bg-white px-4 py-3 text-sm font-semibold text-[#334155] shadow-sm outline-none"
                >

                  {monthlyData
                    .slice()
                    .reverse()
                    .map(
                      (month) => (
                        <option
                          key={
                            month.key
                          }
                          value={
                            month.key
                          }
                        >
                          {
                            month.label
                          }
                        </option>
                      ),
                    )}

                </select>
              )}

            </div>

            {/* Toggle Modo */}
            <div className="mt-6 flex gap-2">

              <button
                type="button"
                onClick={() => {
                  setRangeMode(false);
                  setRangeStartDate("");
                  setRangeEndDate("");
                }}
                className={`rounded-lg px-4 py-2 text-sm font-medium transition ${
                  !rangeMode
                    ? "bg-[#1d1d1f] text-white"
                    : "border-2 border-[#b8c4cf] bg-white text-[#334155] shadow-sm hover:border-[#28566b] hover:bg-[#eef5f8]"
                }`}
              >
                Por mes
              </button>

              <button
                type="button"
                onClick={() => {
                  setRangeMode(true);
                }}
                className={`rounded-lg px-4 py-2 text-sm font-medium transition ${
                  rangeMode
                    ? "bg-[#1d1d1f] text-white"
                    : "border-2 border-[#b8c4cf] bg-white text-[#334155] shadow-sm hover:border-[#28566b] hover:bg-[#eef5f8]"
                }`}
              >
                Por rango
              </button>

            </div>

          </section>

          {error && (
            <div className="mt-6 rounded-2xl bg-[#fff4f2] p-4 text-sm text-[#9a5b50]">
              {error}
            </div>
          )}

          {/* Preparación del expediente nuevo */}
          <section className="mt-8 rounded-[28px] border-2 border-[#d8c5aa] bg-[#fff8ed] p-6 shadow-[0_10px_28px_rgba(95,74,45,0.10)] sm:p-8">

            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#9a805d]">
                  Nueva acción
                </p>
                <h2 className="mt-2 text-xl font-semibold">
                  Generar nuevo expediente
                </h2>
                <p className="mt-1 max-w-2xl text-sm text-[#756b5d]">
                  Seleccioná un período para preparar un PDF con los viajes encontrados.
                </p>
              </div>

              <span className="w-fit rounded-full border border-[#dfceb7] bg-[#fffaf4] px-3 py-1 text-xs font-medium text-[#8f7957]">
                En preparación
              </span>
            </div>

            {/* Selector de Rango (Modo Rango) */}
            {rangeMode && (
            <div className="mt-6 rounded-2xl border-2 border-[#dfcdb4] bg-white p-5 shadow-sm">

              <h2 className="text-lg font-semibold">
                Seleccionar rango de fechas
              </h2>

              <p className="mt-1 text-sm text-[#8a857c]">
                El expediente incluirá los viajes realizados dentro de este rango.
              </p>

              <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:gap-6">

                <div className="flex-1">

                  <label
                    htmlFor="range-start"
                    className="mb-2 block text-xs font-medium text-[#8a857c]"
                  >
                    Desde
                  </label>

                  <input
                    id="range-start"
                    type="date"
                    value={rangeStartDate}
                    onChange={(e) =>
                      setRangeStartDate(
                        e.target.value,
                      )
                    }
                    className="w-full rounded-xl border-2 border-[#b8c4cf] bg-white px-4 py-3 text-sm font-medium text-[#334155] outline-none transition focus:border-[#28566b]"
                  />

                </div>

                <div className="flex-1">

                  <label
                    htmlFor="range-end"
                    className="mb-2 block text-xs font-medium text-[#8a857c]"
                  >
                    Hasta
                  </label>

                  <input
                    id="range-end"
                    type="date"
                    value={rangeEndDate}
                    onChange={(e) =>
                      setRangeEndDate(
                        e.target.value,
                      )
                    }
                    className="w-full rounded-xl border-2 border-[#b8c4cf] bg-white px-4 py-3 text-sm font-medium text-[#334155] outline-none transition focus:border-[#28566b]"
                  />

                </div>

              </div>

            </div>
            )}

            {!rangeMode && (
              <p className="mt-6 rounded-2xl border-2 border-[#dfcdb4] bg-white px-4 py-3 text-sm font-medium text-[#594b3c] shadow-sm">
                Período seleccionado: <span className="font-medium text-[#4f473d]">{selectedMonth}</span>
              </p>
            )}

          </section>

          {loading ? (
            <section className="mt-10 flex min-h-[300px] items-center justify-center rounded-[28px] border border-[#eeeae4] bg-white">

              <p className="text-sm text-[#8a857c]">
                Cargando reportes...
              </p>

            </section>
          ) : (
            <>

                {/* Resumen de la nueva generación */}

              {!rangeMode && (
                <section className="mt-6 grid gap-4 sm:grid-cols-3">

                  <div className="rounded-[24px] border-2 border-[#cbd5df] bg-white p-6 shadow-[0_8px_20px_rgba(15,23,42,0.06)]">

                    <p className="text-sm text-[#8a857c]">
                      Viáticos del mes
                    </p>

                    <p className="mt-3 text-3xl font-semibold">
                      ₡
                      {selectedTotal.toLocaleString(
                        "es-CR",
                      )}
                    </p>

                  </div>

                  <div className="rounded-[24px] border-2 border-[#cbd5df] bg-white p-6 shadow-[0_8px_20px_rgba(15,23,42,0.06)]">

                    <p className="text-sm text-[#8a857c]">
                      Facturas
                    </p>

                    <p className="mt-3 text-3xl font-semibold">
                      {
                        selectedInvoices.length
                      }
                    </p>

                    <p className="mt-1 text-xs text-[#aaa49a]">
                      Del período seleccionado
                    </p>

                  </div>

                  <div className="rounded-[24px] border-2 border-[#111827] bg-[#1d1d1f] p-6 text-white shadow-[0_10px_24px_rgba(15,23,42,0.18)]">

                    <p className="text-sm text-white/60">
                      Expediente mensual
                    </p>

                    <div className="mt-4 grid gap-2 sm:grid-cols-2">
                      <button
                        onClick={handleGenerateReport}
                        disabled={
                          generating ||
                          generatingExcel ||
                          selectedInvoices.length === 0
                        }
                        className="w-full rounded-xl border-2 border-white bg-white px-4 py-3 text-sm font-bold text-[#1d1d1f] shadow-md transition hover:bg-[#e7f0f4] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {generating ? "Generando PDF..." : "Descargar PDF"}
                      </button>

                      <button
                        onClick={handleGenerateExcel}
                        disabled={
                          generating ||
                          generatingExcel ||
                          selectedInvoices.length === 0
                        }
                        className="w-full rounded-xl border-2 border-[#8ed0e7] bg-[#28566b] px-4 py-3 text-sm font-bold text-white shadow-md transition hover:bg-[#34718b] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {generatingExcel ? "Generando Excel..." : "Descargar Excel"}
                      </button>
                    </div>

                  </div>

                </section>
              )}

              {/* =====================================
                  RESUMEN (MODO RANGO)
                  ===================================== */}

              {rangeMode && (
                <section className="mt-6 rounded-[28px] border-2 border-[#111827] bg-[#1d1d1f] p-6 text-white shadow-[0_10px_24px_rgba(15,23,42,0.18)]">

                  <div className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">

                    <div>

                      <p className="text-sm text-white/60">
                        Viajes encontrados
                      </p>

                      <p className="mt-2 text-3xl font-semibold">
                        {
                          selectedInvoices.length
                        }
                      </p>

                      {selectedInvoices.length >
                        0 && (
                        <p className="mt-2 text-sm text-white/80">
                          Total: ₡
                          {selectedTotal.toLocaleString(
                            "es-CR",
                          )}
                        </p>
                      )}

                      {selectedInvoices.length > 0 && (
                        <p className="mt-1 max-w-xl text-xs text-white/60">
                          Incluye todos los viajes entre ambas fechas, incluso varios del mismo día.
                        </p>
                      )}

                    </div>

                    <div className="grid w-full gap-2 sm:w-auto sm:grid-cols-2">
                      <button
                        onClick={handleGenerateReport}
                        disabled={
                          generating ||
                          generatingExcel ||
                          selectedInvoices.length === 0 ||
                          !rangeStartDate ||
                          !rangeEndDate
                        }
                        className="w-full rounded-xl border-2 border-white bg-white px-6 py-3 text-sm font-bold text-[#1d1d1f] shadow-md transition hover:bg-[#e7f0f4] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {generating ? "Generando PDF..." : "Descargar PDF"}
                      </button>

                      <button
                        onClick={handleGenerateExcel}
                        disabled={
                          generating ||
                          generatingExcel ||
                          selectedInvoices.length === 0 ||
                          !rangeStartDate ||
                          !rangeEndDate
                        }
                        className="w-full rounded-xl border-2 border-[#8ed0e7] bg-[#28566b] px-6 py-3 text-sm font-bold text-white shadow-md transition hover:bg-[#34718b] disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {generatingExcel ? "Generando Excel..." : "Descargar Excel"}
                      </button>
                    </div>

                  </div>

                </section>
              )}

              {/* =====================================
                  GRÁFICA (SOLO MODO MES)
                  ===================================== */}

              {!rangeMode && (
                <section className="mt-6 rounded-[28px] border-2 border-[#cbd5df] bg-white p-6 shadow-[0_8px_20px_rgba(15,23,42,0.06)] sm:p-8">

                <h2 className="text-lg font-semibold">
                  Viáticos por mes
                </h2>

                <p className="mt-1 text-sm text-[#8a857c]">
                  Últimos 12 meses
                </p>

                <div className="mt-8 flex h-64 items-end gap-2 sm:gap-4">

                  {monthlyData.map(
                    (month) => {
                      const height =
                        month.amount ===
                        0
                          ? 4
                          : Math.max(
                              (month.amount /
                                maxAmount) *
                                100,
                              8,
                            );

                      const active =
                        month.key ===
                        selectedMonth;

                      return (
                        <button
                          key={
                            month.key
                          }
                          type="button"
                          onClick={() =>
                            setSelectedMonth(
                              month.key,
                            )
                          }
                          title={`${month.label}: ₡${month.amount.toLocaleString("es-CR")} · ${month.documents} factura(s)`}
                          aria-label={`${month.label}: ₡${month.amount.toLocaleString("es-CR")} en ${month.documents} factura(s)`}
                          className="group flex h-full min-w-0 flex-1 flex-col justify-end"
                        >

                          <div className="flex flex-1 flex-col items-center justify-end">

                            <div className="mb-2 h-5 text-center text-[10px] font-medium text-[#6d8290] opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">
                              {month.amount > 0
                                ? `₡${month.amount.toLocaleString("es-CR")}`
                                : "Sin gastos"}
                            </div>

                            <div
                              className={`w-full max-w-12 rounded-t-xl transition ${
                                active
                                  ? "bg-[#28566b] shadow-[0_8px_18px_rgba(40,86,107,0.25)]"
                                  : "bg-[#d9e5ea] group-hover:bg-[#a9c4d0]"
                              }`}
                              style={{
                                height: `${height}%`,
                              }}
                            />

                          </div>

                          <p className="mt-3 truncate text-[10px] font-medium text-[#8a857c] sm:text-xs">
                            {
                              month.shortLabel
                            }
                          </p>

                        </button>
                      );
                    },
                  )}

                </div>

              </section>
              )}

              {/* =====================================
                  MOSTRAR ESTADO RANGO
                  ===================================== */}

              {rangeMode && selectedInvoices.length === 0 && rangeStartDate && rangeEndDate && (
                <section className="mt-6 rounded-[24px] border border-[#eeeae4] bg-white p-10 text-center">

                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#f6f1e9] text-2xl">
                    📄
                  </div>

                  <h3 className="mt-4 font-semibold">
                    No hay viajes realizados en este rango
                  </h3>

                  <p className="mt-2 text-sm text-[#77736c]">
                    Selecciona un rango diferente para encontrar viajes.
                  </p>

                </section>
              )}

              {!rangeMode && (
                <section className="mt-6">

                <h2 className="text-lg font-semibold">
                  Facturas del período
                </h2>

                <p className="mt-1 text-sm text-[#8a857c]">
                  {
                    selectedInvoices.length
                  }{" "}
                  documento(s) · ₡
                  {selectedTotal.toLocaleString(
                    "es-CR",
                  )}
                </p>

                {selectedInvoices.length ===
                0 ? (
                  <div className="mt-4 rounded-[24px] border border-[#eeeae4] bg-white p-10 text-center">

                    <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#f6f1e9] text-2xl">
                      📄
                    </div>

                    <h3 className="mt-4 font-semibold">
                      No hay facturas este mes
                    </h3>

                  </div>
                ) : (
                  <div className="mt-4 space-y-3">

                    {selectedInvoices.map(
                      (invoice) => (
                        <div
                          key={
                            invoice.id
                          }
                          className="rounded-[22px] border border-[#eeeae4] bg-white p-5"
                        >

                          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">

                            <div className="min-w-0">

                              <p className="truncate text-sm font-semibold">
                                {
                                  invoice.provider ??
                                  invoice.fileName ??
                                  "Factura"
                                }
                              </p>

                              <div className="mt-2 space-y-1 text-xs text-[#8a857c]">

                                <p>
                                  <span className="font-medium text-[#55514a]">
                                    Fecha de factura:
                                  </span>{" "}
                                  {formatInvoiceDate(
                                    invoice.tripDate ??
                                      invoice.invoiceDate,
                                  )}
                                </p>

                                <p>
                                  <span className="font-medium text-[#55514a]">
                                    Subida al sistema:
                                  </span>{" "}
                                  {formatUploadedAt(
                                    invoice.uploadedAt,
                                  )}
                                </p>

                                <p>
                                  <span className="font-medium text-[#55514a]">
                                    Categoría:
                                  </span>{" "}
                                  {invoice.category ??
                                    "Sin categoría"}
                                </p>

                              </div>

                            </div>

                            <p className="shrink-0 text-sm font-semibold">
                              {typeof invoice.amount ===
                              "number"
                                ? `₡${invoice.amount.toLocaleString(
                                    "es-CR",
                                  )}`
                                : "—"}
                            </p>

                          </div>

                        </div>
                      ),
                    )}

                  </div>
                )}

              </section>
              )}

              {/* =====================================
                  HISTORIAL DE EXPEDIENTES
                  ===================================== */}

              <section className="mt-16 border-t-2 border-[#d9d0c4] pt-10">

                <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">

                  <div>

                    <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#a18d6d]">
                      Expedientes ya generados
                    </p>

                    <h2 className="mt-2 text-2xl font-semibold">
                      Historial de expedientes
                    </h2>

                    <p className="mt-2 max-w-xl text-sm text-[#77736c]">
                      Consultá aquí los expedientes PDF y Excel generados anteriormente. Esta lista es independiente de los viajes del período que estás preparando.
                    </p>

                  </div>

                  {/* Filtro por fecha */}
                  <div>

                    <label
                      htmlFor="report-date-filter"
                      className="mb-2 block text-xs font-medium text-[#8a857c]"
                    >
                      Fecha de generación
                    </label>

                    <input
                      id="report-date-filter"
                      type="date"
                      value={
                        reportDateFilter
                      }
                      onChange={(
                        event,
                      ) =>
                        {
                          setReportDateFilter(
                            event.target.value,
                          );
                          setCurrentPage(1);
                        }
                      }
                      className="rounded-xl border border-[#e4e0d9] bg-white px-4 py-3 text-sm text-[#55514a] outline-none transition focus:border-[#c8b99f]"
                    />

                  </div>

                </div>

                {filteredReports.length ===
                0 ? (
                  <div className="mt-5 rounded-[24px] border border-[#eeeae4] bg-white p-10 text-center">

                    <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#f6f1e9] text-2xl">
                      📁
                    </div>

                    <h3 className="mt-4 font-semibold">
                      No hay expedientes registrados
                    </h3>

                    <p className="mt-2 text-sm text-[#77736c]">
                      Los PDFs que generés aparecerán aquí.
                    </p>

                  </div>
                ) : (
                  <>

                    <div className="mt-5 space-y-3">

                      {visibleReports.map(
                        (report) => (
                          <article
                            key={
                              report.id
                            }
                            className="rounded-[24px] border border-[#eeeae4] bg-white p-5 shadow-[0_6px_24px_rgba(0,0,0,0.03)]"
                          >

                            <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">

                              <div className="flex min-w-0 items-start gap-4">

                                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#f6f1e9] text-xl">
                                  📄
                                </div>

                                <div className="min-w-0">

                                  <h3 className="font-semibold">
                                    {report.year &&
                                    report.month
                                      ? `Expediente ${report.year}-${String(
                                          report.month,
                                        ).padStart(
                                          2,
                                          "0",
                                        )}`
                                      : report.startDate &&
                                          report.endDate
                                        ? `Expediente ${report.startDate} a ${report.endDate}`
                                        : "Expediente"}
                                  </h3>

                                  <p className="mt-1 text-sm text-[#77736c]">
                                    Generado:{" "}
                                    {formatGeneratedAt(
                                      report.generatedAt,
                                    )}
                                  </p>

                                </div>

                              </div>

                              <button
                                type="button"
                                onClick={() =>
                                  handleOpenReport(
                                    report,
                                  )
                                }
                                disabled={
                                  openingReport ===
                                  report.id
                                }
                                className="shrink-0 rounded-xl bg-[#1d1d1f] px-5 py-3 text-sm font-medium text-white transition hover:bg-[#333] disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {openingReport ===
                                report.id
                                  ? "Abriendo..."
                                  : report.reportType === "excel"
                                    ? "Descargar Excel"
                                    : "Ver PDF"}
                              </button>

                            </div>

                            <div className="mt-5 grid grid-cols-2 gap-4 border-t border-[#eeeae4] pt-4 sm:grid-cols-3">

                              <div>

                                <p className="text-xs text-[#aaa49a]">
                                  Facturas
                                </p>

                                <p className="mt-1 text-sm font-semibold">
                                  {report.invoiceCount ??
                                    0}
                                </p>

                              </div>

                              <div>

                                <p className="text-xs text-[#aaa49a]">
                                  Total
                                </p>

                                <p className="mt-1 text-sm font-semibold">
                                  ₡
                                  {(
                                    report.totalAmount ??
                                    0
                                  ).toLocaleString(
                                    "es-CR",
                                  )}
                                </p>

                              </div>

                              <div>

                                <p className="text-xs text-[#aaa49a]">
                                  Páginas
                                </p>

                                <p className="mt-1 text-sm font-semibold">
                                  {report.pageCount ??
                                    0}
                                </p>

                              </div>

                            </div>

                          </article>
                        ),
                      )}

                    </div>

                    {/* Paginación */}
                    {filteredReports.length >
                      itemsPerPage && (
                      <div className="mt-6 flex items-center justify-between rounded-[20px] border border-[#eeeae4] bg-white px-4 py-3">

                        <button
                          type="button"
                          onClick={() =>
                            setCurrentPage(
                              (page) =>
                                Math.max(
                                  1,
                                  page -
                                    1,
                                ),
                            )
                          }
                          disabled={
                            safeCurrentPage ===
                            1
                          }
                          className="rounded-xl border border-[#e4e0d9] bg-white px-4 py-2 text-sm font-medium text-[#55514a] transition hover:bg-[#f6f3ee] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          ← Anterior
                        </button>

                        <span className="text-xs text-[#8a857c]">
                          {startIndex +
                            1}
                          –
                          {endIndex}{" "}
                          de{" "}
                          {
                            filteredReports.length
                          }{" "}
                          expedientes
                        </span>

                        <button
                          type="button"
                          onClick={() =>
                            setCurrentPage(
                              (page) =>
                                Math.min(
                                  totalPages,
                                  page +
                                    1,
                                ),
                            )
                          }
                          disabled={
                            safeCurrentPage ===
                            totalPages
                          }
                          className="rounded-xl border border-[#e4e0d9] bg-white px-4 py-2 text-sm font-medium text-[#55514a] transition hover:bg-[#f6f3ee] disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Siguiente →
                        </button>

                      </div>
                    )}

                  </>
                )}

              </section>

            </>
          )}

        </div>

        {/* Footer */}
        <footer className="hidden border-t border-[#eeeae4] py-7 text-center lg:block">

          <p className="text-sm font-medium text-[#8a857c]">
            Crystal Reports Cloud
          </p>

          <p className="mt-2 text-xs text-[#aaa49a]">
            © 2026 Infinix Dev. All rights reserved.
          </p>

          <p className="mt-1 text-xs text-[#aaa49a]">
            Developed by Infinix Dev
          </p>

        </footer>

        <MobileNav active="reportes" />

      </div>
    </main>
  );
}
