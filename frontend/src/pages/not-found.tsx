import { Link } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { AlertCircle } from "lucide-react";

/** Shown for an address no page answers to, instead of a blank screen. */
export default function NotFound() {
  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-gray-50" data-testid="page-not-found">
      <Card className="w-full max-w-md mx-4">
        <CardContent className="pt-6">
          <div className="flex mb-4 gap-2 items-center">
            <AlertCircle className="h-8 w-8 text-red-500 shrink-0" />
            <h1 className="text-2xl font-bold text-gray-900">Page not found</h1>
          </div>
          <p className="mt-4 text-sm text-gray-600">
            There is nothing at this address. It may be mistyped, incomplete or no longer available.
          </p>
          <Link to="/" className="mt-4 inline-block text-sm font-medium text-indigo-700 underline underline-offset-2">
            Go to the start page
          </Link>
        </CardContent>
      </Card>
    </div>
  );
}
