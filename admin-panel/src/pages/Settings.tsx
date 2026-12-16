import { useState, useEffect } from "react";
import { supabase } from "../lib/supabase";
import { toast } from "react-toastify";
import Loader from "../components/Loader";
import { openRightNow } from "../lib/openState";

interface RestaurantSettings {
  isOpen: boolean;
  /** Set by the toggle. The only override the site and checkout honour. */
  manuallyClosed?: boolean;
  name: string;
  address: string;
  phone: string;
  email: string;
  latitude: number;
  longitude: number;
  businessHours: {
    [key: string]: { open: string; close: string; closed: boolean };
  };
  deliveryRadius: number;
  taxRate: number;
}

const defaultSettings: RestaurantSettings = {
  isOpen: true,
  name: "Taste of African Cuisine",
  address: "200 Hartford Turnpike, Vernon, CT 06066",
  phone: "8608055121",
  email: "tasteofafricancuisine01@gmail.com",
  latitude: 41.82457,
  longitude: -72.4978,
  businessHours: {
    monday: { open: "11:00", close: "21:00", closed: true },
    tuesday: { open: "11:00", close: "21:00", closed: false },
    wednesday: { open: "11:00", close: "21:00", closed: false },
    thursday: { open: "11:00", close: "21:00", closed: false },
    friday: { open: "11:00", close: "20:00", closed: false },
    saturday: { open: "11:00", close: "21:00", closed: false },
    sunday: { open: "11:00", close: "21:00", closed: true },
  },
  deliveryRadius: 10,
  taxRate: 7.35,
};

export default function Settings() {
  const [settings, setSettings] = useState<RestaurantSettings>(defaultSettings);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    loadSettings();
  }, []);

  // Settings live in the Supabase settings table (key='restaurant', value
  // jsonb) — the same row the webapp banner and mobile app read.
  const loadSettings = async () => {
    try {
      const { data, error } = await supabase
        .from("settings")
        .select("value")
        .eq("key", "restaurant")
        .maybeSingle();
      if (error) throw error;

      if (data?.value) {
        setSettings({ ...defaultSettings, ...(data.value as Partial<RestaurantSettings>) });
      } else {
        await supabase.from("settings").upsert({ key: "restaurant", value: defaultSettings });
      }
    } catch {
      toast.error("Failed to load settings");
    } finally {
      setLoading(false);
    }
  };

  const persistSettings = async (next: RestaurantSettings) => {
    const { error } = await supabase
      .from("settings")
      .upsert({ key: "restaurant", value: next, updated_at: new Date().toISOString() });
    if (error) throw error;
  };

  const saveSettings = async () => {
    setSaving(true);
    try {
      await persistSettings(settings);
      toast.success("Settings saved successfully");
    } catch {
      toast.error("Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  const toggleRestaurant = async () => {
    const newStatus = !settings.isOpen;
    // manuallyClosed is the field the site and the checkout actually honour.
    // This toggle used to write only isOpen, which getOpenState ignores by
    // design — it is derived from businessHours and written back by the mobile
    // app, so it is a cache rather than a decision. The toggle therefore did
    // nothing, and the restaurant could not be closed early.
    const next = { ...settings, isOpen: newStatus, manuallyClosed: !newStatus };
    setSettings(next);

    try {
      await persistSettings(next);
      toast.success(
        newStatus
          ? 'Open — normal hours apply again'
          : 'Closed — the site will refuse orders until you reopen'
      );
    } catch {
      toast.error("Failed to update restaurant status");
      setSettings(prev => ({ ...prev, isOpen: !newStatus, manuallyClosed: newStatus }));
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center h-[70vh]">
        <Loader />
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-gray-900 mb-2">Restaurant Settings</h1>
        <p className="text-gray-600">Manage your restaurant configuration and business hours.</p>
      </div>

      {/* Restaurant Status */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 mb-6">
        {(() => {
          // Two separate facts. openNow is what a customer sees. withinHours
          // ignores the manual switch, so the toggle can be disabled when the
          // schedule has already closed the restaurant — there is nothing for
          // it to do then, and a switch that does nothing invites fiddling.
          const openNow = openRightNow(settings.businessHours, settings.manuallyClosed).open;
          const withinHours = openRightNow(settings.businessHours, false).open;

          return (
            <>
              <div className="flex items-center justify-between gap-4">
                <h2 className="text-xl font-semibold text-gray-900">Restaurant Status</h2>
                <button
                  onClick={toggleRestaurant}
                  disabled={!withinHours}
                  title={withinHours ? undefined : "Closed by the schedule"}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                    settings.isOpen ? 'bg-green-600' : 'bg-gray-200'
                  } ${withinHours ? '' : 'opacity-40 cursor-not-allowed'}`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      settings.isOpen ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
              <div className="mt-4">
                <span className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-sm font-medium ${
                  openNow ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                }`}>
                  <div className={`w-2 h-2 rounded-full ${openNow ? 'bg-green-500' : 'bg-red-500'}`} />
                  {openNow ? 'Open' : 'Closed'}
                </span>
              </div>
            </>
          );
        })()}
      </div>

      {/* Restaurant Info */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 mb-6">
        <h2 className="text-xl font-semibold text-gray-900 mb-4">Restaurant Information</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Restaurant Name</label>
            <input
              type="text"
              value={settings.name}
              onChange={(e) => setSettings(prev => ({ ...prev, name: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Phone Number</label>
            <input
              type="tel"
              value={settings.phone}
              onChange={(e) => setSettings(prev => ({ ...prev, phone: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-sm font-medium text-gray-700 mb-2">Email</label>
            <input
              type="email"
              value={settings.email}
              onChange={(e) => setSettings(prev => ({ ...prev, email: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-sm font-medium text-gray-700 mb-2">Address</label>
            <input
              type="text"
              value={settings.address}
              onChange={(e) => setSettings(prev => ({ ...prev, address: e.target.value }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
        </div>
      </div>

      {/* Business Hours */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 mb-6">
        <h2 className="text-xl font-semibold text-gray-900 mb-4">Business Hours</h2>
        <div className="space-y-4">
          {Object.entries(settings.businessHours).map(([day, hours]) => (
            <div key={day} className="flex items-center gap-4">
              <div className="w-24">
                <span className="text-sm font-medium text-gray-700 capitalize">{day}</span>
              </div>
              <label className="flex items-center">
                <input
                  type="checkbox"
                  checked={!hours.closed}
                  onChange={(e) => setSettings(prev => ({
                    ...prev,
                    businessHours: {
                      ...prev.businessHours,
                      [day]: { ...hours, closed: !e.target.checked }
                    }
                  }))}
                  className="mr-2"
                />
                <span className="text-sm text-gray-600">Open</span>
              </label>
              {!hours.closed && (
                <>
                  <input
                    type="time"
                    value={hours.open}
                    onChange={(e) => setSettings(prev => ({
                      ...prev,
                      businessHours: {
                        ...prev.businessHours,
                        [day]: { ...hours, open: e.target.value }
                      }
                    }))}
                    className="border border-gray-300 rounded px-2 py-1 text-sm"
                  />
                  <span className="text-gray-500">to</span>
                  <input
                    type="time"
                    value={hours.close}
                    onChange={(e) => setSettings(prev => ({
                      ...prev,
                      businessHours: {
                        ...prev.businessHours,
                        [day]: { ...hours, close: e.target.value }
                      }
                    }))}
                    className="border border-gray-300 rounded px-2 py-1 text-sm"
                  />
                </>
              )}
              {hours.closed && (
                <span className="text-red-600 text-sm">Closed</span>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Delivery Settings */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6 mb-6">
        <h2 className="text-xl font-semibold text-gray-900 mb-4">Delivery Settings</h2>
        <p className="text-sm text-gray-500 mb-4">
          Delivery fees are set by Uber Direct and quoted per order — there is no
          fee to configure here.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Delivery Radius (miles)</label>
            <input
              type="number"
              value={settings.deliveryRadius}
              onChange={(e) => setSettings(prev => ({ ...prev, deliveryRadius: parseInt(e.target.value) || 0 }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
            {/* Raising this number was expected to extend delivery, and does
                not: Uber enforces its own radius and refuses any address
                beyond it, measured at 10 road miles on this account in
                December 2026 (Hartford quotes, Storrs at 12.6 miles does
                not). This only moves our own pre-check in the cart, so
                setting it higher than Uber's limit just lets a customer get
                further before being turned away. Raise it after Uber raises
                theirs, not before. */}
            <p className="mt-2 text-xs text-gray-500">
              Uber enforces its own limit (currently 10 road miles) and refuses
              anything beyond it. Ask Uber Direct to extend your radius first,
              then raise this to match.
            </p>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-2">Tax Rate (%)</label>
            <input
              type="number"
              step="0.01"
              value={settings.taxRate}
              onChange={(e) => setSettings(prev => ({ ...prev, taxRate: parseFloat(e.target.value) || 0 }))}
              className="w-full border border-gray-300 rounded-lg px-3 py-2 focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            />
          </div>
        </div>
      </div>

      {/* Save Button */}
      <div className="flex justify-end">
        <button
          onClick={saveSettings}
          disabled={saving}
          className="bg-blue-600 text-white px-6 py-2 rounded-lg font-medium hover:bg-blue-700 focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? "Saving..." : "Save Settings"}
        </button>
      </div>
    </div>
  );
}