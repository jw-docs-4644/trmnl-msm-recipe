/**
 * TRMNL My School Menus — Cloudflare Worker
 *
 * Proxies the My School Menus (Health-e Pro) API and returns
 * transformed JSON suitable for TRMNL's polling/merge_variables.
 *
 * Query params:
 *   org    — organization (district) ID
 *   site   — site (school) ID
 *   menu   — menu ID
 *   site_name — display label for the school (optional)
 *   menu_name — display label for the menu (optional, default "Lunch")
 *   display   — "today", "today_tomorrow", or "week" (optional, default "today")
 */

const BASE_URL = "https://menus.healthepro.com/api";
const API_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0",
};

export default {
  async fetch(request) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    try {
      // Route: /menu — main data endpoint for TRMNL polling
      if (url.pathname === "/menu") {
        return await handleMenu(url.searchParams);
      }

      // Route: /orgs — list all districts (for xhrSelectSearch)
      if (url.pathname === "/orgs") {
        return await handleListOrgs(url.searchParams);
      }

      // Route: /orgs/:org_id/sites — list schools in a district (for xhrSelect)
      const sitesMatch = url.pathname.match(/^\/orgs\/(\d+)\/sites$/);
      if (sitesMatch) {
        return await handleListSites(sitesMatch[1]);
      }

      // Route: /orgs/:org_id/sites/:site_id/menus — list menus for a school (for xhrSelect)
      const menusMatch = url.pathname.match(/^\/orgs\/(\d+)\/sites\/(\d+)\/menus$/);
      if (menusMatch) {
        return await handleListMenus(menusMatch[1], menusMatch[2]);
      }

      return jsonResponse({ error: "Not found. Use /menu?org=...&site=...&menu=..." }, 404);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  },
};

// --- Main menu endpoint ---

async function handleMenu(params) {
  // Parse school_ids as comma-separated: "orgId,siteId,menuId"
  const [orgId, siteId, menuId] = (params.get("school_ids") || "").split(",").map(s => s.trim());

  if (!orgId || !siteId || !menuId) {
    return jsonResponse({ error: "Missing required params: paste the ID block into School IDs" }, 400);
  }

  const siteName = params.get("site_name") || await fetchSiteName(orgId, siteId) || "School";
  const menuName = params.get("menu_name") || "Lunch";
  const displayMode = params.get("display") || "today";

  const today = new Date();
  const targetDates = getTargetDates(displayMode, today);

  // Collect unique months needed
  const monthsNeeded = new Set();
  for (const d of targetDates) {
    monthsNeeded.add(`${d.getFullYear()}-${d.getMonth() + 1}`);
  }

  // Fetch date_overwrites for each month (in parallel)
  const allOverwrites = {};
  await Promise.all(
    [...monthsNeeded].map(async (key) => {
      const [year, month] = key.split("-");
      const overwrites = await fetchDateOverwrites(orgId, menuId, year, month);
      for (const ow of overwrites) {
        allOverwrites[ow.day] = ow;
      }
    })
  );

  // Build days list
  const days = targetDates.map((d) => {
    const dateStr = toISODate(d);
    const parsed = allOverwrites[dateStr]
      ? parseDayItems(allOverwrites[dateStr])
      : { items: [], notice: null };

    return {
      date: formatDate(d),
      date_short: d.toLocaleDateString("en-US", { weekday: "short" }),
      items: parsed.items,
      notice: parsed.notice,
    };
  });

  const data = {
    display: displayMode,
    date: formatDate(today),
    menus: [
      {
        site_name: siteName,
        menu_name: menuName,
        days,
      },
    ],
  };

  return jsonResponse(data);
}

// --- Lookup endpoints for recipe config dropdowns ---

async function handleListOrgs(params) {
  const resp = await fetch(`${BASE_URL}/organizations`, {
    headers: API_HEADERS,
  });
  if (!resp.ok) {
    return jsonResponse({ error: `MSM API returned ${resp.status}` }, 502);
  }
  const json = await resp.json();
  const orgs = [];
  for (const state of json.data || []) {
    for (const org of state.organizations || []) {
      orgs.push({ id: String(org.id), name: `${org.name} (${state.name})` });
    }
  }

  // Filter by search query if provided
  const query = (params.get("q") || "").toLowerCase();
  const filtered = query
    ? orgs.filter((o) => o.name.toLowerCase().includes(query))
    : orgs;

  return jsonResponse(filtered.map((o) => ({ id: o.id, name: o.name })));
}

async function handleListSites(orgId) {
  const resp = await fetch(`${BASE_URL}/organizations/${orgId}/sites/list`, {
    headers: API_HEADERS,
  });
  if (!resp.ok) {
    return jsonResponse({ error: `MSM API returned ${resp.status}` }, 502);
  }
  const json = await resp.json();
  const sites = (json.data || []).map((s) => ({
    [s.name]: s.id,
  }));
  return jsonResponse(sites);
}

async function handleListMenus(orgId, siteId) {
  const resp = await fetch(`${BASE_URL}/organizations/${orgId}/sites/${siteId}/menus`, {
    headers: API_HEADERS,
  });
  if (!resp.ok) {
    return jsonResponse({ error: `MSM API returned ${resp.status}` }, 502);
  }
  const json = await resp.json();
  const menus = (json.data || []).map((m) => ({
    [m.name]: m.id,
  }));
  return jsonResponse(menus);
}

// --- MSM API helpers ---

async function fetchSiteName(orgId, siteId) {
  const resp = await fetch(`${BASE_URL}/organizations/${orgId}/sites/${siteId}`, {
    headers: API_HEADERS,
  });
  if (!resp.ok) return null;
  const json = await resp.json();
  return json.data?.name || null;
}

async function fetchDateOverwrites(orgId, menuId, year, month) {
  const resp = await fetch(
    `${BASE_URL}/organizations/${orgId}/menus/${menuId}/year/${year}/month/${month}/date_overwrites`,
    { headers: API_HEADERS }
  );
  if (!resp.ok) return [];
  const json = await resp.json();
  return json.data || [];
}

function parseDayItems(overwrite) {
  const setting = typeof overwrite.setting === "string"
    ? JSON.parse(overwrite.setting)
    : overwrite.setting;

  const daysOff = setting.days_off || {};
  if (daysOff && typeof daysOff === "object" && daysOff.status) {
    return { items: [], notice: daysOff.description || "No School" };
  }

  const items = (setting.current_display || [])
    .filter((entry) => entry.type === "recipe")
    .map((entry) => entry.name);

  return { items, notice: null };
}

// --- Date helpers ---

function getTargetDates(displayMode, today) {
  if (displayMode === "today") {
    return [today];
  }

  if (displayMode === "today_tomorrow") {
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return [today, tomorrow];
  }

  if (displayMode === "week") {
    const weekday = today.getDay(); // 0=Sun, 1=Mon, ...
    let monday;
    if (weekday === 0 || weekday === 6) {
      // Weekend — show next week
      const daysUntilMonday = weekday === 0 ? 1 : 2;
      monday = new Date(today);
      monday.setDate(monday.getDate() + daysUntilMonday);
    } else {
      monday = new Date(today);
      monday.setDate(monday.getDate() - (weekday - 1));
    }
    return Array.from({ length: 5 }, (_, i) => {
      const d = new Date(monday);
      d.setDate(d.getDate() + i);
      return d;
    });
  }

  return [today];
}

function formatDate(d) {
  const day = d.toLocaleDateString("en-US", { weekday: "short" });
  const month = d.toLocaleDateString("en-US", { month: "short" });
  return `${day}, ${month} ${d.getDate()}`;
}

function toISODate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// --- Response helpers ---

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(),
    },
  });
}
