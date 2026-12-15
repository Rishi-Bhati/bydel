# Public landing page and `/docs`

Every Bydel instance serves two public entry pages at the root of its domain: a short landing page at `/` and this user guide at `/docs`. This page explains what visitors see and how admins control what is shown.

## The root landing page (`/`)

Visiting the root address of your instance (for example `https://mail.example.com/`) shows a short, static, script-free landing page that matches the hosted subscribe and preferences pages, in light and dark mode. From top to bottom it contains:

- A header with your instance name.
- A hero with your instance name (or a custom plain-text title up to 120 characters), a short line of text (up to 280 characters) and a **Subscribe** button linking to the resolved project's `/subscribe` page.
- A **Start here** row of cards:
  - **Subscribe**, linking to `/subscribe`.
  - **Manage subscription**, opening `{p}/manage`. Without a `?t=...` token, `/manage` shows an info page explaining how to open the personal preferences link at the bottom of any recent email, plus a link to subscribe.
  - **Docs**, linking to the built-in user guide at `/docs`.
- A short **How it works** strip: Subscribe, Get updates, Stay in control.
- **Public lists**, only when at least one project is shown on the landing page (see below). With no listed projects the section is left out.
- A permanent **"Built with Bydel"** footer (which also appears on hosted `/subscribe`, `/subscribe/confirm`, `/manage` and `/unsubscribe` pages), with a note that the page uses no scripts or tracking.

The page loads only its own stylesheet and fonts from your instance: no external images, fonts or trackers.

When you have not set a custom line of text, the default line matches the links you show: "Subscribe for updates or manage your email preferences." with both Subscribe and Manage on, "Subscribe for updates by email." with only Subscribe, "Manage your email preferences." with only Manage, and "Updates by email." with neither. A custom line of text is always shown exactly as you wrote it.

### Project visibility

Projects are private by default. A project's name and subscribe link appear on `/` **only when an admin enables Show on public landing page** (`list_on_home`) under **Project → Settings**, and only while the project is active with public signup on. On a custom host mapped to a specific project, other projects are never listed so they stay private.

### Turning it off or customising it

In the admin UI, open **Instance** and expand **Advanced** at the bottom to reach **Public landing page**. From there you can:

- turn **Show public landing page at `/`** off (when off, `/` returns a `302` redirect to the resolved project's `/subscribe` page),
- set a custom **Title** and **Line of text**, and
- individually toggle the **Subscribe button**, **Manage subscription link** and **Docs link**. Turning one off removes it everywhere on the page: the hero button, its card and its step in **How it works** (the strip is left out when fewer than two steps remain). With all three off, the page shows only the hero and the footer.

The **"Built with Bydel"** footer is always shown.

## The built-in user guide (`/docs`)

Every Bydel instance serves this user guide at `/docs`, for example `https://mail.example.com/docs`.

- `/docs` is built from `guide/` into `public/docs/` and served from the running instance, so the documentation matches the version of Bydel you have deployed.
- `/docs` is included in Cloudflare's `assets.run_worker_first` and `public/_headers` with strict security headers (including `frame-ancestors 'none'` and `X-Content-Type-Options: nosniff`).
- `/docs` is served with `X-Robots-Tag: noindex, nofollow` by default so search engines do not index self-hosted copies of the guide.
- `/docs` is a reserved instance path (alongside `/health`, `/admin`, `/setup`, `/admin/cli-auth`, `/home.css` and `/api/webhooks/*`), so it never collides with a project slug or custom host route.
- On every fresh start, `./install.sh`, `npm run dev`, Node/Docker logs, the `/setup` sign-in step and a one-time notice in `/admin` point to `<your-instance-origin>/docs`, and a permanent **Docs** link stays in the admin sidebar.
- If you protect your admin paths with Cloudflare Access or a reverse proxy, you can leave `/docs` public or put it behind the same gate as `/admin` depending on whether you want visitors to read it.
