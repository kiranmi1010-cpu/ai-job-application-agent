# JobPilot Assist (Chrome extension)

The boards JobPilot reads from the server are the ones that allow it. Naukri,
Indeed, Glassdoor and Wellfound all refuse server-side requests (403/406), but
they serve *your* logged-in browser normally. This extension runs inside that
session: it reads the posting you already have open, drafts the letter, and
fills the form. You press submit — nothing is submitted for you.

## Install (2 minutes, unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension` folder.
4. Pin **JobPilot Assist** to the toolbar.

## Where it works

- **Job boards:** LinkedIn, Naukri, Indeed, Glassdoor, Wellfound, foundit, Instahyre, Cutshort, iimjobs, Internshala.
- **Company careers pages:** Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Freshteam, Keka, Darwinbox, Zoho Recruit (forms embedded in an iframe included).
- **Any other site:** click the icon and it injects itself into that tab.

## New in 2.0: works the way Claude did it for you

- **Search for me:** one button searches Naukri, LinkedIn and Indeed with your roles, city,
  years of experience, pay band and "posted in the last N days" (set them in Your details),
  opens and reads the best jobs, and marks each Apply, Maybe or Skip with the reason.
  No Gemini key needed in the extension: the JobPilot server does the checking.
- **Fills every kind of field:** dropdowns that are not real `<select>`s (react-select on
  Greenhouse, Workday's buttons, LinkedIn's city typeahead), styled Yes/No buttons whose real
  input is hidden, rich-text boxes, and number boxes ("1.5 years" becomes 1.5).
- **Pay, notice period and city come from your details**, never from the AI, on every site
  (Naukri chat included). "Expected CTC in INR" gets the full amount, "in lakhs" the number.
- **Presses Next for you** between the steps of a multi-step form, only when nothing required is
  empty and only a button that says Next, Continue or Review. Never Apply, Submit or Send, and never
  on Naukri. Turn it off under Your details.
- **Tells you what is left:** required questions it could not answer are listed in the JP card.
- **Gmail replies via Composio (optional, free):** "Check Gmail for replies" reads the last three
  weeks of mail about your applications and marks interview invites and rejections. It only ever
  calls Composio's read-only `GMAIL_FETCH_EMAILS`, and the key stays in this browser.
- Consent and terms boxes are never ticked.

Self-check on copies of real forms: `npm i --no-save jsdom && node tests/extension.test.mjs`.

## Autopilot (new in 1.9): JP fills, you press Apply

1. Open a job search on LinkedIn or Naukri, open the JP panel, press **Find my best jobs**,
   then **Deep check the top jobs** (reads up to 20 listings).
2. Press **Queue the good ones and start autopilot**. JP opens the first job.
3. Press **Apply / Easy Apply**. JP fills each step as it appears: your details, resume,
   screening questions and the cover letter. It presses Next between steps (you can turn that off), never Apply or Submit.
4. When the site says the application went through, JP marks it applied and opens the
   next job 5 seconds later. **Skip** moves on without applying.

Everything you applied to or skipped is listed under **Autopilot → Applied and skipped**.
Turn automatic filling off under Your details.

## Floating launcher (new in 1.8)

You no longer need to click the toolbar icon. On job boards and careers pages a
purple **JP** button appears in the bottom-right corner when JobPilot spots a job
or an application form, and the first time you open each job a small card pops up
with an AI fit check (score, verdict, why). The score also shows on the button.

- **Open JobPilot** (or click the JP button, or press **Alt+J**) opens the full panel
  inside the page.
- Turn the automatic pop-up or the automatic fit check off under **Your details**.
- Fit checks are cached for a week per job, so they do not use up free AI requests.

## Better letters

- **Your points for this letter**: jot 2-3 things you want to say in your own words.
  The letter is built around them.
- **A sample of your own writing** (in Your details): letters copy your style.
- Every letter is drafted, then reviewed and rewritten by a second "editor" pass,
  and lines that stretch your experience are flagged for you to keep, soften or drop.

## Use

1. Open a posting or an application form.
2. Click the JobPilot Assist icon — it shows the title, company and location it read.
3. Open **Your details** once: name, email, phone, skills, LinkedIn, city, current company, website, and pick your resume file. Then **Save details**.
4. **Draft cover letter** → Gemini (via your deployed JobPilot API) writes a tailored letter.
5. **Fill application form** → fills first/last/full name, email, phone, LinkedIn, website, city, current company and the cover-letter box, and attaches your resume to the upload field. Salary, password and captcha fields are never touched.
6. Review, then press the site's own submit button.

## What it deliberately does not do

- No automatic submitting: Apply, Submit and Send are always yours. The only button JP presses is Next/Continue between form steps.
- No background scraping of pages you did not open.
- No storing of credentials; only the profile details you type, in `chrome.storage.local`.

Automating submission on these boards breaches their terms and gets accounts
banned; captchas and session checks catch it quickly. Preparing the application
is the part worth automating.

## How the job is read

1. `schema.org` `JobPosting` JSON-LD when the page includes it (most do).
2. Otherwise site-specific selectors per board.
3. Falls back to the page title for the job name.

## Files

| File | Role |
|---|---|
| `manifest.json` | Manifest V3; boards and common ATS hosts get the script automatically, other sites through `activeTab` |
| `content.js` | Extracts the posting; fills fields on request |
| `launcher.js` | Floating JP button, auto pop-up card and in-page panel |
| `answer-bank.md` | Your real stories for answers. Kept on your laptop only, never pushed to GitHub |
| `background.js` | Calls `/api/gemini` for the cover letter |
| `popup.html` / `popup.js` | The panel you click |
