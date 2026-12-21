import { Buffer } from "node:buffer";
import type { APIRoute } from "astro";
import { isAdmin, isValidAccessEntry, normalizeEmail } from "../../lib/auth";
import { clientExists, deleteClient, readClient, slugify, writeClient } from "../../lib/storage";
import { isMarketKey } from "../../lib/market";
import type { ClientProfile } from "../../lib/types";
import { brandedErrorPage } from "../../lib/error-page";
import { redirectWithFlash } from "../../lib/flash";
import { contactAccountId, zohoConfigured } from "../../lib/zoho";

export const prerender = false;

const hex = /^#[0-9a-fA-F]{6}$/;
const digits = /^[0-9]{1,32}$/;

// Uploaded logos are stored as data URIs inside the client profile JSON itself:
// data/clients/ already lives on the persistent volume, and snapshot creation passes
// data URIs through untouched, so frozen reports keep the exact logo bytes forever.
const LOGO_TYPES = new Set(["image/png", "image/jpeg", "image/svg+xml", "image/webp"]);
const MAX_LOGO_BYTES = 1_000_000;

function field(form: FormData, name: string) {
  return String(form.get(name) ?? "").trim();
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function errorPage(status: number, message: string) {
  return brandedErrorPage({
    status,
    eyebrow: "Client not saved",
    title: "That didn’t save — here’s why.",
    reason: message,
    reassure: true,
    primaryLabel: "← Back to the client form"
  });
}

export const POST: APIRoute = async ({ request }) => {
  // Creating/editing clients is agency-only (self-guarded — see middleware).
  if (!isAdmin(request)) {
    return errorPage(401, "Admin sign-in required.");
  }

  const form = await request.formData();

  // Deleting removes the endpoint and the sign-in access list with it.
  // Snapshots stay on disk, so existing reports remain viewable by the admin.
  if (field(form, "mode") === "delete") {
    const slug = field(form, "slug");
    let name = slug;
    try {
      name = (await readClient(slug)).name;
    } catch {
      // fall back to the slug for the confirmation message
    }
    try {
      await deleteClient(slug);
    } catch {
      return errorPage(404, "Client profile not found.");
    }
    return redirectWithFlash("/", `${name} was deleted.`);
  }

  const name = field(form, "name");
  const slug = slugify(field(form, "slug") || name);
  const isEdit = field(form, "mode") === "edit";

  if (!name || !slug) {
    return errorPage(400, "Client name and slug are required.");
  }

  // Creating must not silently overwrite an existing profile; edits declare themselves.
  if (!isEdit && (await clientExists(slug))) {
    return brandedErrorPage({
      status: 409,
      eyebrow: "Client not saved",
      title: "That slug is already taken.",
      reason: `A client with the slug "${slug}" already exists.`,
      reassure: true,
      primaryLabel: "← Back to the client form",
      secondary: {
        label: "Edit the existing client instead",
        href: `/admin/clients/${slug}/edit`
      }
    });
  }

  const existing = isEdit ? await readClient(slug).catch(() => undefined) : undefined;

  // Sign-in access list: addresses or "@domain.com" entries, one per line. A typo
  // here would silently lock a coordinator out, so reject rather than drop it.
  const emails = [...new Set(field(form, "emails").split(/[\s,;]+/).map(normalizeEmail).filter(Boolean))];
  const badEntry = emails.find((entry) => !isValidAccessEntry(entry));
  if (badEntry) {
    return errorPage(400, `"${badEntry}" isn't an email address or an @domain entry.`);
  }

  // The Zoho CRM Account that this client's listing-ad requests are filed under.
  const zohoAccountId = field(form, "zoho_account_id");
  if (zohoAccountId && !/^\d{10,25}$/.test(zohoAccountId)) {
    return errorPage(400, "Zoho CRM Account ID must be the Account's record ID — the long number from its Zoho CRM page address.");
  }

  // Who gets this client's reports: a Contact under that Account. Checked in CRM
  // whenever it or the Account changes, so an order can't be linked to another
  // brokerage's Contact. When CRM won't answer (the app's Zoho token may not be
  // allowed to read Contacts), the ID is saved unchecked and the admin is told:
  // an admin types it, and an order whose Contact CRM refuses is still filed.
  const reportContactId = field(form, "zoho_report_contact_id");
  let unchecked = false;
  if (reportContactId) {
    if (!/^\d{10,25}$/.test(reportContactId)) {
      return errorPage(400, "Report Contact must be the Contact's record ID — the long number from its Zoho CRM page address.");
    }
    if (!zohoAccountId) {
      return errorPage(400, "Set the Zoho CRM Account ID before choosing a report Contact.");
    }
    if (reportContactId !== existing?.zoho_report_contact_id || zohoAccountId !== existing?.zoho_account_id) {
      let owner: string | null | undefined;
      try {
        if (zohoConfigured()) owner = await contactAccountId(reportContactId);
      } catch (error) {
        console.error("[client] report Contact check:", error instanceof Error ? error.message : error);
      }
      unchecked = owner === undefined;
      if (!unchecked && owner !== zohoAccountId) {
        return errorPage(400, "That report Contact isn’t under this client’s Zoho CRM Account. Pick a Contact from the list, or add the person to the Account in Zoho CRM first.");
      }
    }
  }

  // Listing websites: the portfolio host is a bare hostname (never a scheme or path,
  // it is spliced into addresses the app shows) and the Stripe Customer is a cus_ id.
  const portfolioHost = field(form, "portfolio_host").toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (portfolioHost && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(portfolioHost)) {
    return errorPage(400, "Portfolio host must be a hostname such as portfolio.acmerealty.com (no https:// and no path).");
  }
  const stripeCustomerId = field(form, "stripe_customer_id");
  if (stripeCustomerId && !/^cus_[A-Za-z0-9]{8,}$/.test(stripeCustomerId)) {
    return errorPage(400, "Stripe Customer ID must look like cus_… (copy it from the customer's page in Stripe).");
  }

  // The client's analytics dashboard — the portal shows a "Dashboard" card when set.
  const dashboardUrl = field(form, "dashboard_url");
  if (dashboardUrl && !isHttpUrl(dashboardUrl)) {
    return errorPage(400, "Dashboard link must be a valid http(s) link.");
  }

  // Logo resolution order: uploaded file > pasted URL > (on edit) the existing logo.
  // A white-label profile must carry its own logo — never another client's.
  let logoUrl = field(form, "logo_url");
  const logoFile = form.get("logo_file");
  if (logoFile instanceof File && logoFile.size > 0) {
    if (!LOGO_TYPES.has(logoFile.type)) {
      return errorPage(400, "Logo must be a PNG, JPEG, SVG, or WebP image.");
    }
    if (logoFile.size > MAX_LOGO_BYTES) {
      return errorPage(400, "Logo file is too large — keep it under 1 MB.");
    }
    const bytes = Buffer.from(await logoFile.arrayBuffer());
    logoUrl = `data:${logoFile.type};base64,${bytes.toString("base64")}`;
  }
  if (!logoUrl && existing) {
    logoUrl = existing.logo_url;
  }
  if (!logoUrl) {
    return errorPage(400, "A logo is required — upload an image file or paste an https link.");
  }

  // A malformed integration ID must be rejected, not silently dropped — otherwise the
  // admin believes the client is configured and pulls later degrade with no explanation.
  const ids: Record<string, string | undefined> = {};
  for (const name of ["meta_page_id", "meta_instagram_id"] as const) {
    const value = field(form, name);
    if (!value) continue;
    if (!digits.test(value)) {
      return errorPage(400, `${name.replaceAll("_", " ")} must be a numeric ID (up to 32 digits).`);
    }
    ids[name] = value;
  }
  const metaPageId = ids.meta_page_id;
  const metaInstagramId = ids.meta_instagram_id;
  // Rybbit site ids come in two forms: the numeric dashboard id (e.g. 9841) and the
  // alphanumeric tracking-snippet id (e.g. e5dd5f537fc2). The API accepts both.
  const rybbitSiteId = field(form, "rybbit_site_id") || undefined;
  if (rybbitSiteId && !/^[a-zA-Z0-9-]{1,64}$/.test(rybbitSiteId)) {
    return errorPage(400, "rybbit site id must be letters, numbers, or hyphens (copy it from the Rybbit dashboard or the site's tracking snippet).");
  }

  // Optional client website — validated as http(s) so a typo can't silently break the
  // listing-URL search later.
  const websiteUrl = field(form, "website_url");
  if (websiteUrl && !isHttpUrl(websiteUrl)) {
    return errorPage(400, "Website URL must be a valid http(s) link (e.g. https://acmerealty.com).");
  }

  // Seller Market Update: which board's monthly statistics this client's updates pull.
  const marketRaw = field(form, "market");
  if (marketRaw && !isMarketKey(marketRaw)) {
    return errorPage(400, "Market statistics region must be one of the listed markets.");
  }
  const market = isMarketKey(marketRaw) ? marketRaw : undefined;

  const client: ClientProfile = {
    slug,
    name,
    logo_url: logoUrl,
    brand_primary: hex.test(field(form, "brand_primary")) ? field(form, "brand_primary") : "#111111",
    brand_accent: hex.test(field(form, "brand_accent")) ? field(form, "brand_accent") : "#c9a86a",
    footer_text: field(form, "footer_text") || name,
    brokerage_name: field(form, "brokerage_name") || name,
    brokerage_address: field(form, "brokerage_address"),
    brokerage_contact: field(form, "brokerage_contact"),
    emails,
    ...(zohoAccountId ? { zoho_account_id: zohoAccountId } : {}),
    ...(reportContactId ? { zoho_report_contact_id: reportContactId } : {}),
    ...(portfolioHost ? { portfolio_host: portfolioHost } : {}),
    // A blank field on edit keeps the id the app created on the client's first order.
    ...(stripeCustomerId || existing?.stripe_customer_id ? { stripe_customer_id: stripeCustomerId || existing?.stripe_customer_id } : {}),
    ...(dashboardUrl ? { dashboard_url: dashboardUrl } : {}),
    ...(metaPageId ? { meta_page_id: metaPageId } : {}),
    ...(metaInstagramId ? { meta_instagram_id: metaInstagramId } : {}),
    ...(rybbitSiteId ? { rybbit_site_id: rybbitSiteId } : {}),
    ...(websiteUrl ? { website_url: websiteUrl } : {}),
    ...(market ? { market } : {})
  };

  await writeClient(client);
  return redirectWithFlash(
    `/c/${client.slug}/`,
    `${isEdit ? "Changes saved." : "Client created — this is their report form."}${
      unchecked ? " Zoho CRM couldn’t confirm the report Contact, so it was saved as typed — double-check the ID." : ""
    }`
  );
};
