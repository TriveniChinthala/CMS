import { useEffect, useState } from "react";
import QRCode from "qrcode";

export function TotpQr({
  otpauthUrl,
  secret,
  accountEmail,
  children,
}: {
  otpauthUrl: string;
  secret: string;
  accountEmail?: string;
  children?: React.ReactNode;
}) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(otpauthUrl, {
      width: 176,
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#030460", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [otpauthUrl]);

  return (
    <div
      className="rounded-md border bg-muted/40 p-3 grid grid-cols-1 sm:grid-cols-[9.5rem_1fr] gap-3 sm:gap-4 items-start"
      data-testid="totp-qr"
    >
      {dataUrl ? (
        <img
          src={dataUrl}
          alt="Authenticator QR code"
          className="h-36 w-36 sm:h-[9.5rem] sm:w-[9.5rem] rounded-sm bg-white mx-auto sm:mx-0 shrink-0"
          data-testid="img-totp-qr"
        />
      ) : (
        <div className="h-36 w-36 sm:h-[9.5rem] sm:w-[9.5rem] rounded-sm bg-white animate-pulse mx-auto sm:mx-0 shrink-0" />
      )}
      <div className="min-w-0 space-y-2">
        <p className="text-[11px] text-muted-foreground">
          Scan with Google Authenticator, Microsoft Authenticator, or Authy.
          {accountEmail ? (
            <>
              {" "}
              Add this account as{" "}
              <span className="font-medium text-foreground break-all">{accountEmail}</span>.
            </>
          ) : null}
        </p>
        <p className="text-[11px] text-muted-foreground">Can&apos;t scan? Enter this key manually:</p>
        <p
          className="font-mono text-xs tracking-wider break-all rounded bg-background border px-2 py-1.5"
          data-testid="text-totp-secret"
        >
          {secret}
        </p>
        {children}
      </div>
    </div>
  );
}
