import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";
import { defineSecret } from "firebase-functions/params";
import type { DocumentReference } from "firebase-admin/firestore";
import * as crypto from "crypto";
import * as nodemailer from "nodemailer";
import ExcelJS from "exceljs";


admin.initializeApp();

const GEMINI_API_KEY =
  defineSecret("GEMINI_API_KEY");

const EMAIL_INGEST_SECRET =
  defineSecret("EMAIL_INGEST_SECRET");

const SMTP_APP_PASSWORD =
  defineSecret("SMTP_APP_PASSWORD");

const MAX_INVOICE_FILE_BYTES =
  10 * 1024 * 1024;

const GEMINI_MAX_ATTEMPTS = 3;

const EMAIL_INVOICE_BATCH_SIZE = 5;

type ReportExportInvoice = {
  id: string;
  provider?: string | null;
  category?: string | null;
  invoiceDate?: string | null;
  tripDate?: string | null;
  tripTime?: string | null;
  amount?: number | null;
  currency?: string | null;
  invoiceNumber?: string | null;
  origin?: string | null;
  destination?: string | null;
  service?: string | null;
  uploadedAt?: admin.firestore.Timestamp | null;
  storagePath?: string | null;
  status?: string | null;
  processingError?: string | null;
  processedAt?: admin.firestore.Timestamp | null;
};

type GeminiUsage = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
};

type GeminiExtractionResult = {
  data: ExtractedInvoiceData;
  usage: GeminiUsage;
};

const recordGeminiUsage = async (
  userId: string,
  usage: GeminiUsage,
) => {
  const monthKey = new Date().toISOString().slice(0, 7);
  const usageRef = admin.firestore()
    .collection("users")
    .doc(userId)
    .collection("aiUsage")
    .doc(monthKey);

  await usageRef.set({
    month: monthKey,
    requestCount: admin.firestore.FieldValue.increment(1),
    inputTokens: admin.firestore.FieldValue.increment(
      usage.promptTokenCount ?? 0,
    ),
    outputTokens: admin.firestore.FieldValue.increment(
      usage.candidatesTokenCount ?? 0,
    ),
    totalTokens: admin.firestore.FieldValue.increment(
      usage.totalTokenCount ?? 0,
    ),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
};

const getReportInvoiceDate = (
  invoice: ReportExportInvoice,
): string | null => {
  const value =
    invoice.tripDate ?? invoice.invoiceDate;

  return value ? value.slice(0, 10) : null;
};

const isReportableInvoice = (
  invoice: ReportExportInvoice,
): boolean => (
  typeof invoice.storagePath === "string" &&
  invoice.storagePath.length > 0 &&
  (
    invoice.status === "confirmed" ||
    invoice.status === "processed" ||
    (
      invoice.status === "review" &&
      invoice.processingError === null &&
      Boolean(invoice.processedAt)
    )
  )
);

const getHeaderValue = (
  value: string | string[] | undefined,
): string => {
  if (Array.isArray(value)) {
    return value[0]?.trim() ?? "";
  }

  return value?.trim() ?? "";
};

const hasValidEmailIngestSecret = (
  req: functions.https.Request,
): boolean => {
  const customHeader = getHeaderValue(
    req.headers["x-crystal-email-secret"],
  );

  const authorization = getHeaderValue(
    req.headers.authorization,
  );

  const bearerSecret = authorization
    .match(/^Bearer\s+(.+)$/i)?.[1]
    ?.trim() ?? "";

  const providedSecret =
    customHeader || bearerSecret;
  const expectedSecret =
    EMAIL_INGEST_SECRET.value();

  if (!providedSecret || !expectedSecret) {
    return false;
  }

  const providedBuffer =
    Buffer.from(providedSecret);
  const expectedBuffer =
    Buffer.from(expectedSecret);

  return (
    providedBuffer.length ===
      expectedBuffer.length &&
    crypto.timingSafeEqual(
      providedBuffer,
      expectedBuffer,
    )
  );
};

const sendUnregisteredEmail = async (
  recipientEmail: string,
): Promise<void> => {
  const transporter =
    nodemailer.createTransport({
      service: "gmail",

      auth: {
        user:
          "crystalreports.facturas@gmail.com",

        pass:
          SMTP_APP_PASSWORD.value(),
      },
    });

  await transporter.sendMail({
    from:
      "Crystal Reports <crystalreports.facturas@gmail.com>",

    to:
      recipientEmail,

    subject:
      "Factura no procesada – Crystal Reports",

    text: `
Hola,

Recibimos tu factura, pero no fue procesada porque la dirección de correo desde la que la enviaste no coincide con la dirección de correo con la que creaste tu cuenta de Crystal Reports.

Importante: para conservar correctamente tus facturas, viajes e historial, debés utilizar siempre la misma cuenta y dirección de correo con la que te registraste en Crystal Reports.

No es necesario crear una nueva cuenta.

Correo desde el que se recibió la factura:
${recipientEmail}

Si ya tenés una cuenta de Crystal Reports creada con otra dirección, ingresá utilizando esa cuenta y reenviá la factura desde el correo asociado a ella.

La factura no fue almacenada ni asignada a ninguna cuenta.

Saludos,

Crystal Reports
Sistema de gestión de gastos
`,
  });
};

/**
 * ==========================================
 * CREAR PERFIL DE USUARIO
 * ==========================================
 */

export const createUserProfile =
  functions
    .runWith({
      maxInstances: 10,
    })
    .auth.user()
    .onCreate(async (user) => {
      const db =
        admin.firestore();

      const userRef =
        db
          .collection("users")
          .doc(user.uid);

      const existingProfile =
        await userRef.get();

      if (existingProfile.exists) {
        return;
      }

      const role =
        user.email ===
        "teaminfinixdev@gmail.com"
          ? "master"
          : "user";

      await userRef.set({
        id: user.uid,

        name:
          user.displayName ??
          "Usuario",

        identification: "",

        email:
          user.email ?? "",

        role,

        travelAllowance: 0,

        currency: "CRC",

        isActive: true,

        createdAt:
          admin.firestore.Timestamp.now(),

        updatedAt:
          admin.firestore.Timestamp.now(),
      });
    });


/**
 * ==========================================
 * LISTAR MODELOS GEMINI
 * ==========================================
 */

export const listGeminiModels =
  functions
    .runWith({
      secrets: [GEMINI_API_KEY],
      maxInstances: 1,
    })
    .https.onCall(
      async (
        data,
        context,
      ) => {
        if (!context.auth) {
          throw new functions.https.HttpsError(
            "unauthenticated",
            "Debés iniciar sesión.",
          );
        }

        const apiKey =
          GEMINI_API_KEY.value();

        if (!apiKey) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "GEMINI_API_KEY no está configurada.",
          );
        }

        try {
          const { GoogleGenAI } =
            await import(
              "@google/genai"
            );

          const ai =
            new GoogleGenAI({
              apiKey,
            });

          const models = [];

          for await (
            const model of
            await ai.models.list()
          ) {
            models.push({
              name:
                model.name,

              displayName:
                model.displayName,
            });
          }

          return {
            success: true,
            models,
          };
        } catch (error) {
          console.error(
            "LIST GEMINI MODELS ERROR:",
            error,
          );

          throw new functions.https.HttpsError(
            "internal",
            "No fue posible consultar los modelos de Gemini.",
          );
        }
      },
    );


/**
 * ==========================================
 * PROCESAR ARCHIVO CON GEMINI
 * ==========================================
 *
 * Función interna reutilizable por:
 * - processInvoice
 * - receiveInvoiceEmail
 */

type ExtractedInvoiceData = {
  provider: string | null;
  category: string | null;
  invoiceDate: string | null;
  tripDate: string | null;
  tripTime: string | null;
  amount: number | null;
  currency: "CRC" | null;
  invoiceNumber: string | null;
  origin: string | null;
  destination: string | null;
  service: string | null;
  distance: number | null;
  duration: number | null;
  paymentMethod: string | null;
};

const processInvoiceWithGeminiOnce = async (
  fileBuffer: Buffer,
  mimeType: string,
): Promise<GeminiExtractionResult> => {
  const supportedTypes = [
    "application/pdf",
    "image/jpeg",
    "image/png",
  ];

  if (!supportedTypes.includes(mimeType)) {
    throw new Error(
      `Tipo de archivo no soportado: ${mimeType}`,
    );
  }

  const apiKey =
    GEMINI_API_KEY.value();

  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY no está configurada.",
    );
  }

  const { GoogleGenAI } =
    await import(
      "@google/genai"
    );

  const ai =
    new GoogleGenAI({
      apiKey,
    });

  const prompt = `
Analizá esta factura o comprobante de gastos de viaje.

El objetivo es extraer únicamente información que aparezca
realmente en el documento.

NO inventés datos.
Si un dato no aparece claramente, devolvé null.

El documento puede corresponder a:
- Uber
- DiDi
- transporte
- combustible
- alimentación
- hospedaje
- peajes
- parqueos
- u otro proveedor.

Identificá automáticamente el proveedor y la categoría.

Respondé exactamente con este objeto JSON:

{
  "provider": string | null,
  "category": string | null,
  "invoiceDate": "YYYY-MM-DD" | null,
  "tripDate": "YYYY-MM-DD" | null,
  "tripTime": "HH:mm" | null,
  "amount": number | null,
  "currency": "CRC" | null,
  "invoiceNumber": string | null,
  "origin": string | null,
  "destination": string | null,
  "service": string | null,
  "distance": number | null,
  "duration": number | null,
  "paymentMethod": string | null
}

Reglas:

- amount debe ser únicamente el monto total final.
- currency debe ser "CRC" para colones costarricenses.
- distance debe expresarse en kilómetros.
- duration debe expresarse en minutos.
- invoiceDate corresponde a la fecha del documento.
- tripDate corresponde a la fecha del viaje cuando aparezca.
- tripTime corresponde a la hora del viaje cuando aparezca.
- provider debe contener el proveedor identificado.
- category debe ser una categoría simple:
  "transporte", "alimentación", "hospedaje",
  "combustible", "peaje", "parqueo" u "otro".
- invoiceNumber debe ser el número de factura,
  recibo, comprobante o documento cuando exista.
- origin y destination deben utilizarse cuando
  aparezcan en el documento.
- service puede contener valores como "UberX",
  "DiDi", "Uber Eats" u otro servicio identificado.

No inventés información.

Respondé únicamente con JSON válido.
`;

  const base64File =
    fileBuffer.toString(
      "base64",
    );

  const response =
    await ai.models.generateContent({
      model:
        "gemini-3.6-flash",

      contents: [
        {
          role: "user",

          parts: [
            {
              inlineData: {
                mimeType,
                data:
                  base64File,
              },
            },

            {
              text:
                prompt,
            },
          ],
        },
      ],

      config: {
        responseMimeType:
          "application/json",
      },
    });

  const responseText =
    response.text?.trim();

  if (!responseText) {
    throw new Error(
      "Gemini no devolvió información.",
    );
  }

  const jsonText =
    responseText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

  const extractedData =
    JSON.parse(
      jsonText,
    ) as Partial<ExtractedInvoiceData>;

  if (
    !extractedData ||
    typeof extractedData !== "object"
  ) {
    throw new Error(
      "Gemini devolvió una respuesta inválida.",
    );
  }

  let amount:
    number | null = null;

  let distance:
    number | null = null;

  let duration:
    number | null = null;

  let currency:
    "CRC" | null = null;

  if (
    typeof extractedData.amount ===
    "number"
  ) {
    amount =
      extractedData.amount;
  }

  if (
    typeof extractedData.distance ===
    "number"
  ) {
    distance =
      extractedData.distance;
  }

  if (
    typeof extractedData.duration ===
    "number"
  ) {
    duration =
      extractedData.duration;
  }

  if (
    extractedData.currency ===
    "CRC"
  ) {
    currency =
      "CRC";
  }

  return {
    data: {
      provider:
      extractedData.provider ??
      null,

      category:
      extractedData.category ??
      null,

      invoiceDate:
      extractedData.invoiceDate ??
      null,

      tripDate:
      extractedData.tripDate ??
      null,

      tripTime:
      extractedData.tripTime ??
      null,

      amount,

      currency,

      invoiceNumber:
      extractedData.invoiceNumber ??
      null,

      origin:
      extractedData.origin ??
      null,

      destination:
      extractedData.destination ??
      null,

      service:
      extractedData.service ??
      null,

      distance,

      duration,

      paymentMethod:
        extractedData.paymentMethod ??
        null,
    },
    usage: {
      promptTokenCount:
        response.usageMetadata?.promptTokenCount,
      candidatesTokenCount:
        response.usageMetadata?.candidatesTokenCount,
      totalTokenCount:
        response.usageMetadata?.totalTokenCount,
    },
  };
};

const isRetryableGeminiError = (
  error: unknown,
): boolean => {
  const message =
    error instanceof Error
      ? error.message
      : String(error);

  return /\b(429|500|502|503|504)\b|timeout|temporar/i.test(
    message,
  );
};

const processInvoiceWithGemini = async (
  fileBuffer: Buffer,
  mimeType: string,
): Promise<GeminiExtractionResult> => {
  let lastError: unknown;

  for (
    let attempt = 1;
    attempt <= GEMINI_MAX_ATTEMPTS;
    attempt += 1
  ) {
    try {
      return await processInvoiceWithGeminiOnce(
        fileBuffer,
        mimeType,
      );
    } catch (error) {
      lastError = error;

      if (
        !isRetryableGeminiError(error) ||
        attempt === GEMINI_MAX_ATTEMPTS
      ) {
        throw error;
      }

      const delayMs = attempt * 1000;

      console.warn(
        "GEMINI TRANSIENT ERROR; RETRYING:",
        {
          attempt,
          delayMs,
          error:
            error instanceof Error
              ? error.message
              : String(error),
        },
      );

      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }

  throw lastError;
};

/**
 * ==========================================
 * PROCESAR FACTURA
 * ==========================================
 *
 * Las facturas viven en:
 *
 * users/{userId}/invoices/{invoiceId}
 *
 * travelId es opcional.
 */

export const processInvoice =
  functions
    .runWith({
      secrets: [GEMINI_API_KEY],

      maxInstances: 5,

      timeoutSeconds: 120,

      memory: "512MB",
    })
    .https.onCall(
      async (
        data,
        context,
      ) => {

        /*
         * ==========================================
         * 1. AUTENTICACIÓN
         * ==========================================
         */

        if (!context.auth) {
          throw new functions.https.HttpsError(
            "unauthenticated",
            "Debés iniciar sesión para procesar una factura.",
          );
        }

        const userId =
          context.auth.uid;

        const db =
          admin.firestore();

        let travelId:
          string | null = null;

        if (
          typeof data?.travelId ===
          "string"
        ) {
          travelId =
            data.travelId;
        }

        const invoiceId =
          data?.invoiceId;

        if (
          typeof invoiceId !==
          "string"
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "invoiceId es obligatorio.",
          );
        }

        /*
         * ==========================================
         * 2. OBTENER FACTURA
         * ==========================================
         */

        const invoiceRef =
          db
            .collection("users")
            .doc(userId)
            .collection("invoices")
            .doc(invoiceId);

        const invoiceSnapshot =
          await invoiceRef.get();

        if (
          !invoiceSnapshot.exists
        ) {
          throw new functions.https.HttpsError(
            "not-found",
            "La factura no existe.",
          );
        }

        const invoice =
          invoiceSnapshot.data();

        if (!invoice) {
          throw new functions.https.HttpsError(
            "not-found",
            "No fue posible obtener los datos de la factura.",
          );
        }

        /*
         * ==========================================
         * 3. VALIDAR PROPIETARIO
         * ==========================================
         */

        if (
          invoice.userId !==
          userId
        ) {
          throw new functions.https.HttpsError(
            "permission-denied",
            "No tenés permiso para procesar esta factura.",
          );
        }


        /*
         * ==========================================
         * 4. VALIDAR VIAJE SI EXISTE
         * ==========================================
         */

        if (
          travelId !== null &&
          invoice.travelId !==
            travelId
        ) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "La factura no pertenece al viaje indicado.",
          );
        }


        /*
         * ==========================================
         * 5. VALIDAR ARCHIVO
         * ==========================================
         */

        if (
          !invoice.storagePath
        ) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "La factura no tiene un archivo asociado.",
          );
        }


        /*
         * ==========================================
         * 6. MARCAR PROCESSING
         * ==========================================
         */

        await invoiceRef.update({
          status:
            "processing",

          processingError:
            null,

          processingAttempts:
            admin.firestore.FieldValue.increment(1),

          lastAttemptAt:
            admin.firestore.FieldValue.serverTimestamp(),
        });


        try {

          /*
           * ==========================================
           * 7. DESCARGAR ARCHIVO
           * ==========================================
           */

          const bucket =
            admin
              .storage()
              .bucket();

          const storageFile =
            bucket.file(
              invoice.storagePath,
            );

          const [
            fileBuffer,
          ] =
            await storageFile.download();

          if (
            !fileBuffer ||
            fileBuffer.length ===
              0
          ) {
            throw new Error(
              "El archivo está vacío.",
            );
          }

          if (
            fileBuffer.length >
            MAX_INVOICE_FILE_BYTES
          ) {
            throw new Error(
              "El archivo excede el tamaño máximo de 10 MB.",
            );
          }

          const mimeType =
            invoice.fileType;

          const supportedTypes = [
            "application/pdf",
            "image/jpeg",
            "image/png",
          ];

          if (
            !supportedTypes.includes(
              mimeType,
            )
          ) {
            throw new Error(
              `Tipo de archivo no soportado: ${mimeType}`,
            );
          }


          /*
           * ==========================================
           * 8. PROCESAR CON GEMINI
           * ==========================================
           */

          const geminiResult =
            await processInvoiceWithGemini(
              fileBuffer,
              mimeType,
            );

          const extractedData = geminiResult.data;

          await recordGeminiUsage(
            userId,
            geminiResult.usage,
          );

          /*
           * ==========================================
           * 9. GUARDAR DATOS
           * ==========================================
           */

          await invoiceRef.update({

            provider:
              extractedData.provider ??
              null,

            category:
              extractedData.category ??
              null,

            invoiceDate:
              extractedData.invoiceDate ??
              null,

            tripDate:
              extractedData.tripDate ??
              null,

            tripTime:
              extractedData.tripTime ??
              null,

            amount:
              extractedData.amount,

            currency:
              extractedData.currency,

            invoiceNumber:
              extractedData.invoiceNumber ??
              null,

            origin:
              extractedData.origin ??
              null,

            destination:
              extractedData.destination ??
              null,

            service:
              extractedData.service ??
              null,

            distance:
              extractedData.distance,

            duration:
              extractedData.duration,

            paymentMethod:
              extractedData.paymentMethod ??
              null,

            status:
              "review",

            processingError:
              null,

            processedAt:
              admin.firestore
                .FieldValue
                .serverTimestamp(),
          });


          /*
           * ==========================================
           * 14. RESPUESTA
           * ==========================================
           */

          return {
            success:
              true,

            invoiceId,

            status:
              "review",

            data:
              extractedData,
          };

        } catch (error) {

          console.error(
            "PROCESS INVOICE ERROR:",
            error,
          );

          let processingError =
            "Error desconocido al procesar la factura.";

          if (
            error instanceof Error
          ) {
            processingError =
              error.message;
          }

          await invoiceRef.update({
            status:
              "failed",

            processingError,

            lastAttemptAt:
              admin.firestore
                .FieldValue
                .serverTimestamp(),
          });

          throw new functions.https.HttpsError(
            "internal",
            "No fue posible procesar la factura.",
          );
        }
      },
    );


/**
 * ==========================================
 * GENERAR EXPEDIENTE MENSUAL
 * ==========================================
 *
 * Une los PDFs originales del período.
 *
 * El período mensual se determina por
 * uploadedAt, NO por invoiceDate ni tripDate.
 *
 * Cada generación crea un expediente
 * independiente.
 *
 * Los expedientes anteriores NO se reemplazan.
 */

const buildInvoiceExcelWorkbook = async (
  title: string,
  periodLabel: string,
  invoices: ReportExportInvoice[],
): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook();

  workbook.creator = "Crystal Reports";
  workbook.created = new Date();
  workbook.modified = new Date();

  const primaryColor = "28566B";
  const accentColor = "F6F1E9";
  const white = "FFFFFF";
  const dark = "1D1D1F";

  const detail = [...invoices].sort((a, b) => {
    const dateA = getReportInvoiceDate(a) ?? "9999-12-31";
    const dateB = getReportInvoiceDate(b) ?? "9999-12-31";
    const dateOrder = dateA.localeCompare(dateB);

    if (dateOrder !== 0) {
      return dateOrder;
    }

    return (a.tripTime ?? "99:99").localeCompare(
      b.tripTime ?? "99:99",
    );
  });

  const daily = new Map<
    string,
    { count: number; amount: number }
  >();

  const hourly = new Map<
    string,
    { count: number; amount: number }
  >();

  detail.forEach((invoice) => {
    const date =
      getReportInvoiceDate(invoice) ??
      "Sin fecha";
    const hour =
      invoice.tripTime?.slice(0, 2) ??
      "Sin hora";
    const amount =
      typeof invoice.amount === "number"
        ? invoice.amount
        : 0;

    const dailyEntry = daily.get(date) ?? {
      count: 0,
      amount: 0,
    };
    dailyEntry.count += 1;
    dailyEntry.amount += amount;
    daily.set(date, dailyEntry);

    const hourlyEntry = hourly.get(hour) ?? {
      count: 0,
      amount: 0,
    };
    hourlyEntry.count += 1;
    hourlyEntry.amount += amount;
    hourly.set(hour, hourlyEntry);
  });

  const styleHeader = (
    row: ExcelJS.Row,
  ) => {
    row.font = {
      bold: true,
      color: { argb: white },
    };
    row.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: primaryColor },
    };
    row.alignment = {
      vertical: "middle",
      horizontal: "center",
      wrapText: true,
    };
  };

  const styleTitle = (
    sheet: ExcelJS.Worksheet,
    lastColumn: string,
  ) => {
    sheet.mergeCells(`A1:${lastColumn}1`);
    sheet.mergeCells(`A2:${lastColumn}2`);
    sheet.getCell("A1").value = title;
    sheet.getCell("A2").value = periodLabel;
    sheet.getCell("A1").font = {
      size: 18,
      bold: true,
      color: { argb: dark },
    };
    sheet.getCell("A2").font = {
      italic: true,
      color: { argb: "6D8290" },
    };
    sheet.getRow(1).height = 28;
    sheet.getRow(2).height = 20;
  };

  const summary = workbook.addWorksheet("Comparativo");
  styleTitle(summary, "D");
  summary.getCell("A4").value = "Resumen del expediente";
  summary.getCell("A4").font = { bold: true, size: 12 };
  summary.getCell("A5").value = "Total de viajes";
  summary.getCell("B5").value = detail.length;
  summary.getCell("C5").value = "Total gastado";
  summary.getCell("D5").value = detail.reduce(
    (total, invoice) => total + (
      typeof invoice.amount === "number"
        ? invoice.amount
        : 0
    ),
    0,
  );
  summary.getRow(5).font = { bold: true };
  summary.getCell("B5").numFmt = "0";
  summary.getCell("D5").numFmt = '₡#,##0.00';
  summary.getRow(5).fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: accentColor },
  };

  summary.getCell("A7").value = "Fecha";
  summary.getCell("B7").value = "Día";
  summary.getCell("C7").value = "Viajes";
  summary.getCell("D7").value = "Total del día";
  styleHeader(summary.getRow(7));

  let summaryRow = 8;
  Array.from(daily.entries()).forEach(([date, data]) => {
    const row = summary.getRow(summaryRow);
    row.values = [date, date === "Sin fecha" ? "" : new Date(`${date}T12:00:00`).toLocaleDateString("es-CR", { weekday: "long" }), data.count, data.amount];
    row.getCell(4).numFmt = '₡#,##0.00';
    summaryRow += 1;
  });
  summary.getRow(summaryRow).values = ["TOTAL", "", detail.length, detail.reduce((total, invoice) => total + (typeof invoice.amount === "number" ? invoice.amount : 0), 0)];
  summary.getRow(summaryRow).font = { bold: true };
  summary.getRow(summaryRow).getCell(4).numFmt = '₡#,##0.00';
  summary.autoFilter = `A7:D${Math.max(summaryRow - 1, 7)}`;
  summary.views = [{ showGridLines: false, state: "frozen", ySplit: 7 }];
  summary.columns = [
    { width: 15 },
    { width: 18 },
    { width: 12 },
    { width: 18 },
  ];

  const byHour = workbook.addWorksheet("Por hora");
  styleTitle(byHour, "D");
  byHour.getCell("A4").value = "Comparativo por hora";
  byHour.getCell("A4").font = { bold: true, size: 12 };
  byHour.getRow(6).values = ["Hora", "Viajes", "Total", "Participación"];
  styleHeader(byHour.getRow(6));

  const totalAmount = detail.reduce((total, invoice) => total + (typeof invoice.amount === "number" ? invoice.amount : 0), 0);
  let hourRow = 7;
  Array.from(hourly.entries())
    .sort(([hourA], [hourB]) => hourA.localeCompare(hourB))
    .forEach(([hour, data]) => {
      const row = byHour.getRow(hourRow);
      row.values = [hour === "Sin hora" ? hour : `${hour}:00`, data.count, data.amount, totalAmount ? data.amount / totalAmount : 0];
      row.getCell(3).numFmt = '₡#,##0.00';
      row.getCell(4).numFmt = "0.0%";
      hourRow += 1;
    });
  byHour.getRow(hourRow).values = ["TOTAL", detail.length, totalAmount, 1];
  byHour.getRow(hourRow).font = { bold: true };
  byHour.getRow(hourRow).getCell(3).numFmt = '₡#,##0.00';
  byHour.getRow(hourRow).getCell(4).numFmt = "0.0%";
  byHour.autoFilter = `A6:D${Math.max(hourRow - 1, 6)}`;
  byHour.views = [{ showGridLines: false, state: "frozen", ySplit: 6 }];
  byHour.columns = [
    { width: 16 },
    { width: 12 },
    { width: 18 },
    { width: 16 },
  ];

  const details = workbook.addWorksheet("Detalle");
  styleTitle(details, "J");
  details.getRow(4).values = [
    "Fecha del viaje",
    "Hora",
    "Proveedor",
    "Categoría",
    "Origen",
    "Destino",
    "Referencia",
    "Servicio",
    "Monto",
    "Estado",
  ];
  styleHeader(details.getRow(4));

  detail.forEach((invoice, index) => {
    const row = details.getRow(index + 5);
    row.values = [
      getReportInvoiceDate(invoice) ?? "Sin fecha",
      invoice.tripTime ?? "Sin hora",
      invoice.provider ?? "Sin proveedor",
      invoice.category ?? "Sin categoría",
      invoice.origin ?? "",
      invoice.destination ?? "",
      invoice.invoiceNumber ?? "",
      invoice.service ?? "",
      typeof invoice.amount === "number" ? invoice.amount : null,
      invoice.status ?? "",
    ];
    row.getCell(9).numFmt = '₡#,##0.00';
  });
  details.autoFilter = `A4:J${Math.max(detail.length + 4, 4)}`;
  details.views = [{ showGridLines: false, state: "frozen", ySplit: 4 }];
  details.columns = [
    { width: 16 },
    { width: 12 },
    { width: 18 },
    { width: 18 },
    { width: 24 },
    { width: 24 },
    { width: 18 },
    { width: 20 },
    { width: 16 },
    { width: 16 },
  ];

  [summary, byHour, details].forEach((sheet) => {
    if (sheet.views.length === 0) {
      sheet.views = [{ showGridLines: false }];
    }
    sheet.eachRow((row) => {
      row.alignment = {
        vertical: "middle",
        ...row.alignment,
      };
    });
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
};

export const generateMonthlyReport =
  functions
    .runWith({
      maxInstances: 3,

      timeoutSeconds: 120,

      memory: "512MB",
    })
    .https.onCall(
      async (
        data,
        context,
      ) => {

        /*
         * ==========================================
         * 1. AUTENTICACIÓN
         * ==========================================
         */

        if (!context.auth) {
          throw new functions.https.HttpsError(
            "unauthenticated",
            "Debés iniciar sesión.",
          );
        }

        const userId =
          context.auth.uid;


        /*
         * ==========================================
         * 2. VALIDAR PERÍODO
         * ==========================================
         */

        const year =
          data?.year;

        const month =
          data?.month;

        if (
          typeof year !==
            "number" ||
          typeof month !==
            "number" ||
          month < 1 ||
          month > 12
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "year y month son obligatorios.",
          );
        }


        /*
         * ==========================================
         * 3. FIRESTORE
         * ==========================================
         */

        const db =
          admin.firestore();


        /*
         * ==========================================
         * 4. OBTENER FACTURAS
         * ==========================================
         */

        const invoicesSnapshot =
          await db
            .collection("users")
            .doc(userId)
            .collection("invoices")
            .get();


        /*
         * ==========================================
         * 5. TIPO DE FACTURA
         * ==========================================
         */

        type MonthlyInvoice = {
  id: string;

  tripDate?:
    string | null;

  invoiceDate?:
    string | null;

  uploadedAt?:
    admin.firestore.Timestamp |
    null;

  storagePath?:
    string | null;

  fileType?:
    string | null;

  amount?:
    number | null;

  status?:
    string | null;

  processingError?:
    string | null;

  processedAt?:
    admin.firestore.Timestamp |
    null;
};


        /*
         * ==========================================
         * 6. CONVERTIR DOCUMENTOS
         * ==========================================
         */

        const invoices:
          MonthlyInvoice[] =
          invoicesSnapshot.docs.map(
            (invoiceDoc) => ({
              id:
                invoiceDoc.id,

              ...(
                invoiceDoc.data() as Omit<
                  MonthlyInvoice,
                  "id"
                >
              ),
            }),
          );


        /*
         * ==========================================
         * 7. FILTRAR FACTURAS DEL PERÍODO
         * ==========================================
         *
         * El período se determina por uploadedAt.
         *
         * Ejemplo:
         *
         * Factura:
         * 31/07/2026
         *
         * Subida:
         * 16/08/2026
         *
         * Pertenece a:
         * AGOSTO 2026
         */

        const filteredInvoices =
  invoices
    .filter(
      (invoice) => {
        if (!invoice.uploadedAt) {
          return false;
        }

        const uploadedDate =
          invoice.uploadedAt.toDate();

        return (
          uploadedDate.getFullYear() === year &&
          uploadedDate.getMonth() + 1 === month
        );
      },
    )
    .filter(
      (invoice) =>
        typeof invoice.storagePath === "string" &&
        invoice.storagePath.length > 0,
    )
    .filter(
      (invoice) =>
        invoice.status === "confirmed" ||
        invoice.status === "processed" ||
        (
          invoice.status === "review" &&
          invoice.processingError === null &&
          invoice.processedAt
        ),
    );

        /*
         * ==========================================
         * 8. ORDENAR FACTURAS
         * ==========================================
         *
         * uploadedAt define el período.
         *
         * tripDate / invoiceDate
         * definen el orden dentro
         * del expediente.
         */

        filteredInvoices.sort(
          (a, b) => {

            const dateA =
              a.tripDate ??
              a.invoiceDate ??
              "";

            const dateB =
              b.tripDate ??
              b.invoiceDate ??
              "";

            return dateA.localeCompare(
              dateB,
            );
          },
        );


        /*
         * ==========================================
         * 9. VALIDAR FACTURAS
         * ==========================================
         */

        if (
          filteredInvoices.length ===
          0
        ) {
          throw new functions.https.HttpsError(
            "not-found",
            "No existen facturas confirmadas para este período.",
          );
        }


        /*
         * ==========================================
         * 10. CREAR PDF
         * ==========================================
         */

        const {
          PDFDocument,
        } =
          await import(
            "pdf-lib"
          );

        const mergedPdf =
          await PDFDocument.create();

        const bucket =
          admin
            .storage()
            .bucket();

        let pdfCount = 0;

        const includedInvoiceIds: string[] = [];


        /*
         * ==========================================
         * 11. UNIR PDFs
         * ==========================================
         */

        for (
          const invoice of
          filteredInvoices
        ) {

          const storagePath =
            invoice.storagePath;

          if (
            typeof storagePath !==
            "string"
          ) {
            continue;
          }

          if (
            invoice.fileType !==
            "application/pdf"
          ) {
            continue;
          }

          const file =
            bucket.file(
              storagePath,
            );

          const [
            buffer,
          ] =
            await file.download();

          if (
            !buffer ||
            buffer.length ===
              0
          ) {
            continue;
          }

          const sourcePdf =
            await PDFDocument.load(
              buffer,
            );

          const pages =
            await mergedPdf.copyPages(
              sourcePdf,
              sourcePdf.getPageIndices(),
            );

          pages.forEach(
            (page) => {
              mergedPdf.addPage(
                page,
              );
            },
          );

          includedInvoiceIds.push(
            invoice.id,
          );

          pdfCount++;
        }


        /*
         * ==========================================
         * 12. VALIDAR RESULTADO
         * ==========================================
         */

        if (
          pdfCount === 0 ||
          mergedPdf.getPageCount() ===
            0
        ) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "No se encontraron PDFs válidos para unir.",
          );
        }


        /*
         * ==========================================
         * 13. CALCULAR MONTO
         * ==========================================
         */

        const totalAmount =
          filteredInvoices.reduce(
            (total, invoice) =>
              total +
              (
                typeof invoice.amount ===
                "number"
                  ? invoice.amount
                  : 0
              ),
            0,
          );


        /*
         * ==========================================
         * 14. GENERAR PDF
         * ==========================================
         */

        const mergedBuffer =
          await mergedPdf.save();


        /*
         * ==========================================
         * 15. CREAR REGISTRO ÚNICO
         * ==========================================
         */

        const reportRef =
          db
            .collection("users")
            .doc(userId)
            .collection("reports")
            .doc();

        const reportId =
          reportRef.id;


        /*
         * ==========================================
         * 16. RUTA ÚNICA DEL PDF
         * ==========================================
         */

        const reportPath =
          `users/${userId}/reports/${year}-${String(
            month,
          ).padStart(
            2,
            "0",
          )}/${reportId}.pdf`;

        const reportFile =
          bucket.file(
            reportPath,
          );


        /*
         * ==========================================
         * 17. GUARDAR PDF
         * ==========================================
         */

        await reportFile.save(
          Buffer.from(
            mergedBuffer,
          ),
          {
            metadata: {
              contentType:
                "application/pdf",

              metadata: {
                userId,

                reportId,

                year:
                  String(year),

                month:
                  String(month),

                invoiceCount:
                  String(
                    pdfCount,
                  ),

                totalAmount:
                  String(
                    totalAmount,
                  ),
              },
            },
          },
        );


        /*
         * ==========================================
         * 18. GENERAR URL TEMPORAL
         * ==========================================
         */

        const [
          url,
        ] =
          await reportFile.getSignedUrl(
            {
              action:
                "read",

              expires:
                Date.now() +
                1000 *
                  60 *
                  60,
            },
          );


        /*
         * ==========================================
         * 19. GUARDAR HISTORIAL EN FIRESTORE
         * ==========================================
         */

        await reportRef.set({

          id:
            reportId,

          userId,

          year,

          month,

          invoiceCount:
            pdfCount,

          invoiceIds:
            includedInvoiceIds,

          totalAmount,

          pageCount:
            mergedPdf.getPageCount(),

          storagePath:
            reportPath,

          generatedAt:
            admin.firestore
              .FieldValue
              .serverTimestamp(),

        });


        /*
         * ==========================================
         * 20. RESPUESTA
         * ==========================================
         */

        return {

          success:
            true,

          reportId,

          year,

          month,

          invoiceCount:
            pdfCount,

          totalAmount,

          pageCount:
            mergedPdf.getPageCount(),

          storagePath:
            reportPath,

          url,
        };
      },

      
    );

/**
 * ==========================================
 * OBTENER URL TEMPORAL DEL REPORTE
 * ==========================================
 */

export const getReportUrl =
  functions
    .https.onCall(
      async (
        data,
        context,
      ) => {

        /*
         * ==========================================
         * 1. AUTENTICACIÓN
         * ==========================================
         */

        if (!context.auth) {
          throw new functions.https.HttpsError(
            "unauthenticated",
            "Debés iniciar sesión.",
          );
        }

        const userId =
          context.auth.uid;


        /*
         * ==========================================
         * 2. VALIDAR PARÁMETRO
         * ==========================================
         */

        const storagePath =
          data?.storagePath;

        if (
          typeof storagePath !==
          "string" ||
          storagePath.length === 0
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "storagePath es obligatorio.",
          );
        }

        /*
         * ==========================================
         * 3. VALIDAR PROPIEDAD
         * ==========================================
         *
         * El storagePath debe empezar con:
         * users/{userId}/reports/
         */

        const expectedPrefix =
          `users/${userId}/reports/`;

        if (
          !storagePath.startsWith(
            expectedPrefix,
          )
        ) {
          throw new functions.https.HttpsError(
            "permission-denied",
            "No tenés permiso para acceder a este reporte.",
          );
        }


        /*
         * ==========================================
         * 4. GENERAR URL TEMPORAL
         * ==========================================
         */

        try {
          const bucket =
            admin
              .storage()
              .bucket();

          const file =
            bucket.file(storagePath);

          const [
            url,
          ] =
            await file.getSignedUrl(
              {
                action:
                  "read",

                expires:
                  Date.now() +
                  1000 *
                    60 *
                    60,
              },
            );

          return {
            success: true,
            url,
          };
        } catch (error) {
          console.error(
            "ERROR GENERANDO URL TEMPORAL:",
            error,
          );

          throw new functions.https.HttpsError(
            "internal",
            "No fue posible obtener la URL del reporte.",
          );
        }
      },
    );


/**
 * ==========================================
 * GENERAR EXPEDIENTE POR RANGO DE FECHAS
 * ==========================================
 *
 * Genera un expediente uniendo PDFs de facturas
 * cuyas fechas reales de viaje/factura estén
 * dentro del rango seleccionado.
 *
 * Parámetros:
 * - startDate: YYYY-MM-DD (incluida)
 * - endDate: YYYY-MM-DD (incluida)
 *
 * Cada generación crea un expediente independiente.
 */

export const generateRangeReport =
  functions
    .runWith({
      maxInstances: 3,

      timeoutSeconds: 120,

      memory: "512MB",
    })
    .https.onCall(
      async (
        data,
        context,
      ) => {

        /*
         * ==========================================
         * 1. AUTENTICACIÓN
         * ==========================================
         */

        if (!context.auth) {
          throw new functions.https.HttpsError(
            "unauthenticated",
            "Debés iniciar sesión.",
          );
        }

        const userId =
          context.auth.uid;


        /*
         * ==========================================
         * 2. VALIDAR FECHAS
         * ==========================================
         */

        const startDate =
          data?.startDate;

        const endDate =
          data?.endDate;

        if (
          typeof startDate !==
            "string" ||
          typeof endDate !==
            "string"
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "startDate y endDate son obligatorios.",
          );
        }

        /*
         * Validar formato YYYY-MM-DD
         */

        const dateRegex =
          /^\d{4}-\d{2}-\d{2}$/;

        if (
          !dateRegex.test(startDate) ||
          !dateRegex.test(endDate)
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "Las fechas deben estar en formato YYYY-MM-DD.",
          );
        }

        /*
         * Validar que startDate <= endDate
         */

        if (startDate > endDate) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "La fecha inicial no puede ser posterior a la fecha final.",
          );
        }


        /*
         * ==========================================
         * 3. FIRESTORE
         * ==========================================
         */

        const db =
          admin.firestore();


        /*
         * ==========================================
         * 4. OBTENER FACTURAS
         * ==========================================
         */

        const invoicesSnapshot =
          await db
            .collection("users")
            .doc(userId)
            .collection("invoices")
            .get();


        /*
         * ==========================================
         * 5. TIPO DE FACTURA
         * ==========================================
         */

        type RangeInvoice = {
          id: string;

          tripDate?:
            string | null;

          invoiceDate?:
            string | null;

          storagePath?:
            string | null;

          fileType?:
            string | null;

          amount?:
            number | null;

          status?:
            string | null;

          processingError?:
            string | null;

          processedAt?:
            admin.firestore.Timestamp |
            null;
        };


        /*
         * ==========================================
         * 6. CONVERTIR DOCUMENTOS
         * ==========================================
         */

        const invoices:
          RangeInvoice[] =
          invoicesSnapshot.docs.map(
            (invoiceDoc) => ({
              id:
                invoiceDoc.id,

              ...(
                invoiceDoc.data() as Omit<
                  RangeInvoice,
                  "id"
                >
              ),
            }),
          );


        /*
         * ==========================================
         * 7. FILTRAR FACTURAS POR RANGO
         * ==========================================
         *
         * El rango se determina por tripDate y usa
         * invoiceDate como respaldo.
         *
         * Se incluyen ambas fechas
         * (startDate y endDate).
         *
         * Ejemplo:
         *
         * Viaje: 31/07/2026
         * Factura subida: 02/09/2026
         * Período: 31/08/2026 → 25/09/2026
         *
         * El viaje del 31/07 NO se incluye
         * (antes del 31/08).
         *
         * Un viaje del 01/09 SÍ se incluye
         * (dentro del rango).
         */

        const filteredInvoices =
          invoices
            .filter(
              (invoice) => {
                const invoiceDate =
                  invoice.tripDate ??
                  invoice.invoiceDate;

                if (!invoiceDate) {
                  return false;
                }

                return (
                  invoiceDate.slice(0, 10) >=
                    startDate &&
                  invoiceDate.slice(0, 10) <=
                    endDate
                );
              },
            )
            .filter(
              (invoice) =>
                typeof invoice.storagePath ===
                  "string" &&
                invoice.storagePath.length >
                  0,
            )
            .filter(
              (invoice) =>
                invoice.status ===
                  "confirmed" ||
                invoice.status ===
                  "processed" ||
                (
                  invoice.status ===
                    "review" &&
                  invoice.processingError ===
                    null &&
                  invoice.processedAt
                ),
            );

        /*
         * ==========================================
         * 8. VALIDAR VIAJES ENCONTRADOS
         * ==========================================
         */

        if (
          filteredInvoices.length ===
          0
        ) {
          throw new functions.https.HttpsError(
            "not-found",
            "No existen viajes dentro del rango seleccionado.",
          );
        }


        /*
         * ==========================================
         * 9. ORDENAR FACTURAS
         * ==========================================
         *
         * tripDate / invoiceDate
         * definen el orden dentro
         * del expediente.
         */

        filteredInvoices.sort(
          (a, b) => {

            const dateA =
              a.tripDate ??
              a.invoiceDate ??
              "";

            const dateB =
              b.tripDate ??
              b.invoiceDate ??
              "";

            return dateA.localeCompare(
              dateB,
            );
          },
        );


        /*
         * ==========================================
         * 10. CREAR PDF
         * ==========================================
         */

        const {
          PDFDocument,
        } =
          await import(
            "pdf-lib"
          );

        const mergedPdf =
          await PDFDocument.create();

        const bucket =
          admin
            .storage()
            .bucket();

        let pdfCount = 0;

        const includedInvoiceIds: string[] = [];


        /*
         * ==========================================
         * 11. UNIR PDFs
         * ==========================================
         */

        for (
          const invoice of
          filteredInvoices
        ) {

          const storagePath =
            invoice.storagePath;

          if (
            typeof storagePath !==
            "string"
          ) {
            continue;
          }

          if (
            invoice.fileType !==
            "application/pdf"
          ) {
            continue;
          }

          const file =
            bucket.file(
              storagePath,
            );

          const [
            buffer,
          ] =
            await file.download();

          if (
            !buffer ||
            buffer.length ===
              0
          ) {
            continue;
          }

          const sourcePdf =
            await PDFDocument.load(
              buffer,
            );

          const pages =
            await mergedPdf.copyPages(
              sourcePdf,
              sourcePdf.getPageIndices(),
            );

          pages.forEach(
            (page) => {
              mergedPdf.addPage(
                page,
              );
            },
          );

          includedInvoiceIds.push(
            invoice.id,
          );

          pdfCount++;
        }


        /*
         * ==========================================
         * 12. VALIDAR RESULTADO
         * ==========================================
         */

        if (
          pdfCount === 0 ||
          mergedPdf.getPageCount() ===
            0
        ) {
          throw new functions.https.HttpsError(
            "failed-precondition",
            "No se encontraron PDFs válidos para unir.",
          );
        }


        /*
         * ==========================================
         * 13. CALCULAR MONTO
         * ==========================================
         */

        const totalAmount =
          filteredInvoices.reduce(
            (total, invoice) =>
              total +
              (
                typeof invoice.amount ===
                "number"
                  ? invoice.amount
                  : 0
              ),
            0,
          );


        /*
         * ==========================================
         * 14. GENERAR PDF
         * ==========================================
         */

        const mergedBuffer =
          await mergedPdf.save();


        /*
         * ==========================================
         * 15. CREAR REGISTRO ÚNICO
         * ==========================================
         */

        const reportRef =
          db
            .collection("users")
            .doc(userId)
            .collection("reports")
            .doc();

        const reportId =
          reportRef.id;


        /*
         * ==========================================
         * 16. RUTA ÚNICA DEL PDF
         * ==========================================
         */

        const reportPath =
          `users/${userId}/reports/${startDate}-to-${endDate}/${reportId}.pdf`;

        const reportFile =
          bucket.file(
            reportPath,
          );


        /*
         * ==========================================
         * 17. GUARDAR PDF
         * ==========================================
         */

        await reportFile.save(
          Buffer.from(
            mergedBuffer,
          ),
          {
            metadata: {
              contentType:
                "application/pdf",

              metadata: {
                userId,

                reportId,

                startDate,

                endDate,

                invoiceCount:
                  String(
                    pdfCount,
                  ),

                totalAmount:
                  String(
                    totalAmount,
                  ),
              },
            },
          },
        );


        /*
         * ==========================================
         * 18. GENERAR URL TEMPORAL
         * ==========================================
         */

        const [
          url,
        ] =
          await reportFile.getSignedUrl(
            {
              action:
                "read",

              expires:
                Date.now() +
                1000 *
                  60 *
                  60,
            },
          );


        /*
         * ==========================================
         * 19. GUARDAR HISTORIAL EN FIRESTORE
         * ==========================================
         */

        await reportRef.set({

          id:
            reportId,

          userId,

          startDate,

          endDate,

          invoiceCount:
            pdfCount,

          invoiceIds:
            includedInvoiceIds,

          totalAmount,

          pageCount:
            mergedPdf.getPageCount(),

          storagePath:
            reportPath,

          generatedAt:
            admin.firestore
              .FieldValue
              .serverTimestamp(),

        });


        /*
         * ==========================================
         * 20. RESPUESTA
         * ==========================================
         */

        return {

          success:
            true,

          reportId,

          startDate,

          endDate,

          invoiceCount:
            pdfCount,

          totalAmount,

          pageCount:
            mergedPdf.getPageCount(),

          storagePath:
            reportPath,

          url,
        };
      },

      
    );

/**
 * ==========================================
 * EXPORTAR EXPEDIENTE A EXCEL
 * ==========================================
 */

export const generateExcelReport =
  functions
    .runWith({
      maxInstances: 3,
      timeoutSeconds: 120,
      memory: "512MB",
    })
    .https.onCall(async (data, context) => {
      if (!context.auth) {
        throw new functions.https.HttpsError(
          "unauthenticated",
          "Debés iniciar sesión.",
        );
      }

      const mode = data?.mode;
      const db = admin.firestore();
      const userId = context.auth.uid;
      const snapshot = await db
        .collection("users")
        .doc(userId)
        .collection("invoices")
        .get();

      const invoices = snapshot.docs.map(
        (invoiceDoc) => ({
          id: invoiceDoc.id,
          ...(
            invoiceDoc.data() as Omit<
              ReportExportInvoice,
              "id"
            >
          ),
        }),
      );

      let periodLabel: string;
      let filteredInvoices: ReportExportInvoice[];

      if (mode === "month") {
        const year = data?.year;
        const month = data?.month;

        if (
          typeof year !== "number" ||
          typeof month !== "number" ||
          month < 1 ||
          month > 12
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "year y month son obligatorios.",
          );
        }

        periodLabel = `Período de subida: ${String(
          month,
        ).padStart(2, "0")}/${year}`;
        filteredInvoices = invoices.filter(
          (invoice) => {
            if (!invoice.uploadedAt) {
              return false;
            }

            const uploadedDate =
              invoice.uploadedAt.toDate();

            return (
              uploadedDate.getFullYear() === year &&
              uploadedDate.getMonth() + 1 === month
            );
          },
        );
      } else if (mode === "range") {
        const startDate = data?.startDate;
        const endDate = data?.endDate;
        const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

        if (
          typeof startDate !== "string" ||
          typeof endDate !== "string" ||
          !dateRegex.test(startDate) ||
          !dateRegex.test(endDate) ||
          startDate > endDate
        ) {
          throw new functions.https.HttpsError(
            "invalid-argument",
            "Seleccioná un rango de fechas válido.",
          );
        }

        periodLabel = `Rango de viaje: ${startDate} a ${endDate}`;
        filteredInvoices = invoices.filter(
          (invoice) => {
            const invoiceDate =
              getReportInvoiceDate(invoice);

            return Boolean(
              invoiceDate &&
              invoiceDate >= startDate &&
              invoiceDate <= endDate,
            );
          },
        );
      } else {
        throw new functions.https.HttpsError(
          "invalid-argument",
          "El tipo de exportación no es válido.",
        );
      }

      filteredInvoices = filteredInvoices.filter(
        isReportableInvoice,
      );

      if (filteredInvoices.length === 0) {
        throw new functions.https.HttpsError(
          "not-found",
          "No hay facturas procesadas dentro del período seleccionado.",
        );
      }

      const workbookBuffer =
        await buildInvoiceExcelWorkbook(
          "Crystal Reports | Comparativo de viajes",
          periodLabel,
          filteredInvoices,
        );

      const reportRef = db
        .collection("users")
        .doc(userId)
        .collection("reports")
        .doc();
      const reportId = reportRef.id;
      const reportPath =
        `users/${userId}/reports/excel/${reportId}.xlsx`;
      const reportFile = admin
        .storage()
        .bucket()
        .file(reportPath);

      await reportFile.save(workbookBuffer, {
        metadata: {
          contentType:
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
      });

      const [url] = await reportFile.getSignedUrl({
        action: "read",
        expires: Date.now() + 1000 * 60 * 60,
      });

      await reportRef.set({
        id: reportId,
        userId,
        reportType: "excel",
        periodLabel,
        invoiceCount: filteredInvoices.length,
        invoiceIds: filteredInvoices.map(
          (invoice) => invoice.id,
        ),
        storagePath: reportPath,
        generatedAt:
          admin.firestore.FieldValue.serverTimestamp(),
      });

      return {
        success: true,
        url,
        reportId,
        invoiceCount: filteredInvoices.length,
        fileName: "comparativo-viajes.xlsx",
      };
    });

/**
 * ==========================================
 * RECIBIR FACTURA DESDE CORREO
 * ==========================================
 *
 * Recibe una factura enviada por correo.
 *
 * Flujo:
 * - Valida la solicitud HTTP.
 * - Valida el secreto.
 * - Identifica al usuario por senderEmail.
 * - Convierte el archivo Base64 a Buffer.
 * - Guarda el archivo en Firebase Storage.
 * - Crea el documento de factura en Firestore.
 *
 * Todavía NO procesa con Gemini.
 */

export const receiveInvoiceEmail =
  functions
    .runWith({
      secrets: [
        EMAIL_INGEST_SECRET,
        SMTP_APP_PASSWORD,
      ],
      maxInstances: 3,
      timeoutSeconds: 60,
      memory: "256MB",
    })
    .https.onRequest(
      async (req, res) => {
        let invoiceRef:
          DocumentReference | null = null;

        try {
          /*
           * ==========================================
           * 1. VALIDAR MÉTODO
           * ==========================================
           */

          if (req.method !== "POST") {
            res.status(405).json({
              success: false,
              error:
                "Método no permitido.",
            });

            return;
          }

          /*
           * ==========================================
           * 2. VALIDAR SECRET
           * ==========================================
           */

          if (!hasValidEmailIngestSecret(req)) {
            console.warn(
              "EMAIL INGEST UNAUTHORIZED:",
              {
                hasCustomSecretHeader: Boolean(
                  req.headers[
                    "x-crystal-email-secret"
                  ],
                ),
                hasAuthorizationHeader: Boolean(
                  req.headers.authorization,
                ),
                userAgent:
                  req.get("user-agent") ??
                  "unknown",
              },
            );

            res.status(401).json({
              success: false,
              error:
                "No autorizado.",
            });

            return;
          }

          /*
           * ==========================================
           * 3. OBTENER DATOS
           * ==========================================
           */

          const {
            senderEmail,
            fileName,
            mimeType,
            fileBase64,
            travelId,
          } = req.body ?? {};

          if (
            typeof senderEmail !==
            "string" ||
            typeof fileName !==
            "string" ||
            typeof mimeType !==
            "string" ||
            typeof fileBase64 !==
            "string"
          ) {
            res.status(400).json({
              success: false,
              error:
                "Datos de factura incompletos.",
            });

            return;
          }

          const normalizedSenderEmail =
            senderEmail.trim().toLowerCase();

          if (!normalizedSenderEmail) {
            res.status(400).json({
              success: false,
              error:
                "El correo remitente es obligatorio.",
            });

            return;
          }

          /*
           * ==========================================
           * 4. BUSCAR USUARIO
           * ==========================================
           */

          const db =
            admin.firestore();

          const usersSnapshot =
            await db
              .collection("users")
              .where(
                "email",
                "==",
                normalizedSenderEmail,
              )
              .limit(1)
              .get();
          if (
            usersSnapshot.empty
          ) {
            try {
              await sendUnregisteredEmail(
                normalizedSenderEmail,
              );
            } catch (
              emailError
            ) {
              console.error(
                "ERROR ENVIANDO AVISO DE CORREO NO REGISTRADO:",
                emailError,
              );
            }

            res.status(200).json({
              success: false,
              registered: false,
              message:
                "El correo remitente no está registrado en Crystal Reports.",
            });

            return;
          }

          const userId =
            usersSnapshot.docs[0].id;

          const userData =
            usersSnapshot.docs[0].data();

          /*
           * ==========================================
           * 5. VALIDAR ARCHIVO
           * ==========================================
           */

          const fileBuffer =
            Buffer.from(
              fileBase64,
              "base64",
            );
          const fileHash =
            crypto
              .createHash("sha256")
              .update(fileBuffer)
              .digest("hex");

          if (
            fileBuffer.length ===
            0
          ) {

            
            res.status(400).json({
              success: false,
              error:
                "El archivo está vacío.",
            });

            return;
          }

          if (
            fileBuffer.length >
            MAX_INVOICE_FILE_BYTES
          ) {
            res.status(413).json({
              success: false,
              error:
                "El archivo excede el tamaño máximo de 10 MB.",
            });

            return;
          }

          const supportedTypes = [
            "application/pdf",
            "image/jpeg",
            "image/png",
          ];

          if (
            !supportedTypes.includes(
              mimeType,
            )
          ) {
            res.status(400).json({
              success: false,
              error:
                `Tipo de archivo no soportado: ${mimeType}`,
            });

            return;
          }

          /*
           * ==========================================
           * 6. EVITAR DUPLICADOS
           * ==========================================
           */

          const duplicateSnapshot =
            await db
              .collection("users")
              .doc(userId)
              .collection("invoices")
              .where(
                "fileHash",
                "==",
                fileHash,
              )
              .limit(1)
              .get();

          if (
            !duplicateSnapshot.empty
          ) {
            const duplicateInvoice =
              duplicateSnapshot.docs[0];

            const duplicateData =
              duplicateInvoice.data();

            const duplicateIsComplete =
              typeof duplicateData.amount ===
                "number" &&
              duplicateData.processedAt &&
              duplicateData.processingError ==
                null &&
              (
                duplicateData.status ===
                  "review" ||
                duplicateData.status ===
                  "confirmed"
              );

            if (!duplicateIsComplete) {
              console.log(
                "FACTURA DUPLICADA PENDIENTE; SE CONSERVA LA ORIGINAL:",
                {
                  userId,
                  fileHash,
                  invoiceId:
                    duplicateInvoice.id,
                  status:
                    duplicateData.status ??
                    "uploaded",
                },
              );

              res.status(200).json({
                success: true,
                duplicate: true,
                pending: true,
                message:
                  "Esta factura ya está registrada y pendiente de procesamiento.",
                invoiceId:
                  duplicateInvoice.id,
                status:
                  duplicateData.status ??
                  "uploaded",
              });

              return;
            }

            console.log(
              "FACTURA DUPLICADA DETECTADA:",
              {
                userId,
                fileHash,
                invoiceId:
                  duplicateInvoice.id,
              },
            );

            res.status(200).json({
              success: true,
              duplicate: true,
              message:
                "Esta factura ya fue registrada anteriormente.",
              invoiceId:
                duplicateInvoice.id,
            });

            return;
          }

          /*
           * ==========================================
           * 7. CREAR FACTURA
           * ==========================================
           */

          invoiceRef =
            db
              .collection("users")
              .doc(userId)
              .collection("invoices")
              .doc();

          const invoiceId =
            invoiceRef.id;

          /*
           * ==========================================
           * 7. GUARDAR ARCHIVO EN STORAGE
           * ==========================================
           */

          const bucket =
            admin.storage().bucket();

          const safeFileName =
            fileName.replace(
              /[^a-zA-Z0-9._-]/g,
              "_",
            );

          const storagePath =
            `users/${userId}/invoices/${invoiceId}/${safeFileName}`;

          const storageFile =
            bucket.file(
              storagePath,
            );

          await storageFile.save(
            fileBuffer,
            {
              metadata: {
                contentType:
                  mimeType,
              },
            },
          );

          /*
           * ==========================================
           * 8. CREAR DOCUMENTO FIRESTORE
           * ==========================================
           */

          const invoiceData = {
            id:
              invoiceId,

            userId,

            fileHash,

            ...(travelId ? { travelId } : {}),

            fileName:
              safeFileName,

            fileType:
              mimeType,

            storagePath,

            uploadedAt:
              admin.firestore
                .FieldValue
                .serverTimestamp(),

            provider:
              null,

            category:
              null,

            invoiceDate:
              null,

            tripDate:
              null,

            tripTime:
              null,

            amount:
              null,

            currency:
              null,

            invoiceNumber:
              null,

            origin:
              null,

            destination:
              null,

            service:
              null,

            distance:
              null,

            duration:
              null,

            paymentMethod:
              null,

            status:
              "uploaded",

            processingError:
              null,

            source:
              "email",

            processingAttempts:
              0,
          };

          await invoiceRef.set(
            invoiceData,
          );

          console.log(
            "FACTURA RECIBIDA DESDE CORREO Y ENCOLADA:",
            {
              userId,
              invoiceId,
              senderEmail:
                normalizedSenderEmail,
              storagePath,
            },
          );

          res.status(200).json({
            success: true,

            message:
              "Factura recibida y encolada para procesamiento.",

            userId,

            invoiceId,

            userName:
              userData.name ??
              null,

            senderEmail:
              normalizedSenderEmail,

            storagePath,

            status:
              "uploaded",
          });
        } catch (error) {
          console.error(
            "ERROR RECIBIENDO FACTURA POR CORREO:",
            error,
          );

          if (
            invoiceRef !== null
          ) {
            try {
              await invoiceRef.update({
                status:
                  "failed",

                processingError:
                  error instanceof Error
                    ? error.message
                    : "Error desconocido al procesar la factura.",

                lastAttemptAt:
                  admin.firestore
                    .FieldValue
                    .serverTimestamp(),
              });
            } catch (
              updateError
            ) {
              console.error(
                "ERROR ACTUALIZANDO FACTURA DESPUÉS DEL ERROR:",
                updateError,
              );
            }
          }

          res.status(500).json({
            success: false,
            error:
              "Error interno procesando la factura.",
          });
        }
      },
    );

const processQueuedEmailInvoice = async (
  invoiceRef: FirebaseFirestore.DocumentReference,
): Promise<void> => {
  const db = admin.firestore();

  const claimed = await db.runTransaction(
    async (transaction) => {
      const snapshot = await transaction.get(invoiceRef);
      const invoice = snapshot.data();

      const processingAttempts =
        typeof invoice?.processingAttempts ===
        "number"
          ? invoice.processingAttempts
          : 0;

      const canProcess =
        invoice?.status === "uploaded" ||
        (invoice?.status === "failed" &&
          processingAttempts < 3);

      if (
        !invoice ||
        invoice.source !== "email" ||
        !canProcess
      ) {
        return false;
      }

      transaction.update(invoiceRef, {
        status: "processing",
        processingError: null,
        processingAttempts:
          admin.firestore.FieldValue.increment(1),
        lastAttemptAt:
          admin.firestore.FieldValue.serverTimestamp(),
      });

      return true;
    },
  );

  if (!claimed) {
    return;
  }

  const startedAt = Date.now();

  try {
    const snapshot = await invoiceRef.get();
    const invoice = snapshot.data();

    if (!invoice?.storagePath || !invoice.fileType) {
      throw new Error(
        "La factura no tiene un archivo asociado.",
      );
    }

    const storageFile = admin
      .storage()
      .bucket()
      .file(invoice.storagePath);

    const [fileBuffer] = await storageFile.download();

    if (!fileBuffer.length) {
      throw new Error("El archivo está vacío.");
    }

    if (fileBuffer.length > MAX_INVOICE_FILE_BYTES) {
      throw new Error(
        "El archivo excede el tamaño máximo de 10 MB.",
      );
    }

    const geminiResult = await processInvoiceWithGemini(
      fileBuffer,
      invoice.fileType,
    );

    const extractedData = geminiResult.data;

    const emailUserId =
      invoiceRef.parent.parent?.id;

    if (emailUserId) {
      await recordGeminiUsage(
        emailUserId,
        geminiResult.usage,
      );
    }

    await invoiceRef.update({
      provider: extractedData.provider,
      category: extractedData.category,
      invoiceDate: extractedData.invoiceDate,
      tripDate: extractedData.tripDate,
      tripTime: extractedData.tripTime,
      amount: extractedData.amount,
      currency: extractedData.currency,
      invoiceNumber: extractedData.invoiceNumber,
      origin: extractedData.origin,
      destination: extractedData.destination,
      service: extractedData.service,
      distance: extractedData.distance,
      duration: extractedData.duration,
      paymentMethod: extractedData.paymentMethod,
      status: "review",
      processingError: null,
      processedAt:
        admin.firestore.FieldValue.serverTimestamp(),
      processingDurationMs: Date.now() - startedAt,
    });

    console.log("EMAIL INVOICE PROCESSED:", {
      invoiceId: invoiceRef.id,
      sizeBytes: fileBuffer.length,
      durationMs: Date.now() - startedAt,
    });
  } catch (error) {
    const processingError =
      error instanceof Error
        ? error.message
        : "Error desconocido al procesar la factura.";

    await invoiceRef.update({
      status: "failed",
      processingError,
      processingDurationMs: Date.now() - startedAt,
    });

    console.error("EMAIL INVOICE PROCESSING ERROR:", {
      invoiceId: invoiceRef.id,
      error: processingError,
    });
  }
};

/**
 * Procesa de forma asíncrona las facturas recibidas por correo. Separar este
 * trabajo del endpoint HTTP evita que Apps Script espere a Gemini.
 */
export const processQueuedEmailInvoices =
  functions
    .runWith({
      secrets: [GEMINI_API_KEY],
      maxInstances: 1,
      timeoutSeconds: 540,
      memory: "512MB",
    })
    .pubsub.schedule("every 5 minutes")
    .onRun(async () => {
      const invoicesQuery = admin
        .firestore()
        .collectionGroup("invoices")
        .where("source", "==", "email");

      const [uploadedSnapshot, failedSnapshot] =
        await Promise.all([
          invoicesQuery
            .where("status", "==", "uploaded")
            .limit(EMAIL_INVOICE_BATCH_SIZE)
            .get(),
          invoicesQuery
            .where("status", "==", "failed")
            .limit(EMAIL_INVOICE_BATCH_SIZE)
            .get(),
        ]);

      const queuedInvoices = [
        ...uploadedSnapshot.docs,
        ...failedSnapshot.docs,
      ]
        .filter((invoice) => {
          const attempts = invoice.data()
            .processingAttempts;

          return (
            invoice.data().status ===
              "uploaded" ||
            (typeof attempts === "number" &&
              attempts < 3)
          );
        })
        .slice(0, EMAIL_INVOICE_BATCH_SIZE);

      console.log("QUEUED EMAIL INVOICES:", {
        count: queuedInvoices.length,
      });

      for (const invoice of queuedInvoices) {
        await processQueuedEmailInvoice(invoice.ref);
      }

      return null;
    });
