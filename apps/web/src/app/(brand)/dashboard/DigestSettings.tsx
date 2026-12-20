"use client";

// Issue #1017: Brand email digest preferences UI component
// Issue #1479: wired to the brand digest-preferences API
import { useEffect, useState } from "react";
import { createApiClient } from "@/lib/api";

interface DigestPreferences {
  enabled: boolean;
  frequency: "daily" | "weekly" | "monthly";
}

export function DigestSettings({ brandId, apiToken }: { brandId: string; apiToken?: string }) {
  const [preferences, setPreferences] = useState<DigestPreferences>({
    enabled: false,
    frequency: "weekly",
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!apiToken) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    void createApiClient(apiToken)
      .get(`/brands/${brandId}/digest-preferences`)
      .then((res) => {
        if (cancelled) return;
        const data = res.data?.preferences ?? res.data;
        if (data && typeof data.enabled === "boolean") {
          setPreferences({
            enabled: data.enabled,
            frequency: data.frequency ?? "weekly",
          });
        }
      })
      .catch(() => {
        if (!cancelled) setError("Couldn't load digest preferences.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [brandId, apiToken]);

  const handleSave = async () => {
    if (!apiToken) {
      setError("You must be signed in to save preferences.");
      return;
    }
    setSaving(true);
    setSaved(false);
    setError("");

    try {
      const res = await createApiClient(apiToken).put(
        `/brands/${brandId}/digest-preferences`,
        preferences
      );
      const savedPrefs = res.data?.preferences;
      if (savedPrefs) {
        setPreferences({
          enabled: savedPrefs.enabled,
          frequency: savedPrefs.frequency,
        });
      }
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch {
      setError("Couldn't save digest preferences. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <h3 className="mb-4 text-lg font-semibold text-gray-900">Email Performance Digest</h3>
      <p className="mb-6 text-sm text-gray-600">
        Receive a periodic summary of your challenge performance, completion rates, and spend.
      </p>

      {loading ? (
        <p className="text-sm text-gray-600">Loading preferences...</p>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center">
            <input
              type="checkbox"
              id="digest-enabled"
              checked={preferences.enabled}
              onChange={(e) => setPreferences({ ...preferences, enabled: e.target.checked })}
              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <label htmlFor="digest-enabled" className="ml-2 text-sm font-medium text-gray-700">
              Enable email digest
            </label>
          </div>

          {preferences.enabled && (
            <div>
              <label
                htmlFor="digest-frequency"
                className="mb-2 block text-sm font-medium text-gray-700"
              >
                Frequency
              </label>
              <select
                id="digest-frequency"
                value={preferences.frequency}
                onChange={(e) =>
                  setPreferences({
                    ...preferences,
                    frequency: e.target.value as DigestPreferences["frequency"],
                  })
                }
                className="block w-full rounded-md border-gray-300 shadow-sm focus:border-blue-500 focus:ring-blue-500 sm:text-sm"
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </div>
          )}

          <button
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center rounded-md border border-transparent bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save Preferences"}
          </button>

          {saved && (
            <p className="text-sm font-medium text-green-600">✓ Preferences saved successfully</p>
          )}
          {error && (
            <p role="alert" className="text-sm font-medium text-red-600">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
