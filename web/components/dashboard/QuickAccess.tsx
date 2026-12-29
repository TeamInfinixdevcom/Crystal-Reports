"use client";

import Link from "next/link";

export default function QuickAccess() {
  const items = [
    {
      icon: "📄",
      title: "Mis facturas",
      description: "Consultá tus facturas y documentos.",
      href: "/viajes",
      tone: "blue",
    },
    {
      icon: "📊",
      title: "Reportes",
      description: "Consultá tus viáticos y generá expedientes.",
      href: "/reportes",
      tone: "green",
    },
    {
      icon: "👤",
      title: "Mi perfil",
      description: "Actualizá tu información.",
      href: "/perfil",
      tone: "amber",
    },
  ];

  return (
    <section className="mt-10">
      <h2 className="mb-4 text-lg font-semibold">
        Accesos rápidos
      </h2>

      <div className="grid gap-4 lg:grid-cols-3">
        {items.map((item) => (
          <Link
            key={item.title}
            href={item.href}
            className={`group flex items-center justify-between rounded-[24px] border-2 p-5 text-left shadow-[0_8px_22px_rgba(15,23,42,0.08)] transition-all hover:-translate-y-0.5 hover:shadow-[0_12px_28px_rgba(15,23,42,0.14)] active:scale-[0.98] ${
              item.tone === "blue"
                ? "border-[#9ec4d4] bg-[#eaf5f9]"
                : item.tone === "green"
                  ? "border-[#a8ceb5] bg-[#edf8ef]"
                  : "border-[#dfc48d] bg-[#fff7e8]"
            }`}
          >
            <div className="flex items-center gap-4">
              <div className={`flex h-12 w-12 items-center justify-center rounded-2xl text-xl shadow-sm ${
                item.tone === "blue"
                  ? "bg-[#c9e7f1]"
                  : item.tone === "green"
                    ? "bg-[#ccebd4]"
                    : "bg-[#ffe4ad]"
              }`}>
                {item.icon}
              </div>

              <div>
                <h3 className="font-semibold text-[#1d1d1f]">
                  {item.title}
                </h3>

                <p className="mt-1 text-sm text-[#53616b]">
                  {item.description}
                </p>
              </div>
            </div>

            <span className="text-2xl font-semibold text-[#28566b] transition-transform group-hover:translate-x-1">
              →
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
