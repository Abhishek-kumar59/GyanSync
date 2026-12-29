# GyanSync — Study Suite

GyanSync is a full-stack study companion for students. It combines task management, a study timetable, subject files, progress tracking, an admin dashboard, and an AI study assistant in one web app.

- **Frontend:** React + TypeScript + Vite + Tailwind CSS
- **Backend:** Node.js + Express + MongoDB (Mongoose)
- **Deployed client:** https://gyan-sync.vercel.app
- **Deployed server:** https://gyan-sync-server.vercel.app

---

## Features

### Student
- **Accounts:** Sign up, sign in, and admin sign in. Passwords are hashed with bcrypt.
- **Password reset:** Enter your email. If the account exists, GyanSync sends a reset link that is valid for **15 minutes**. The reset page asks only for the new password and the confirmation.
- **Dashboard:** Daily goal progress, tasks, timetable, and subject files.
- **Tasks:** Add, complete, and delete tasks with priority (`low`, `medium`, `high`) and category.
- **Timetable / Schedule:** Add and delete study slots by day, time, subject, and color.
- **Subject files:** Create folders, upload files, preview them, download them, and delete them. Uploaded files are stored as base64 data in MongoDB.
- **Study sessions and statistics:** Track study time and view statistics charts.
- **AI study assistant:** A chat overlay that uses Google Gemini and supports math formatting with KaTeX.
- **Profile and settings:** Edit profile details, change password, toggle dark mode, and log out of other sessions.
- **Session check:** The client checks the session every 5 seconds and logs out when the token becomes invalid.

### Admin
- Admin dashboard with user list, search, and pagination.
- Platform statistics and active-user count.
- Register a new student account and delete users.
- Admin-only API checks use the `isAdmin` flag on the user record.

---

## Project Structure

```
.
├── client/                       # React frontend (Vite)
│   ├── App.tsx                   # Main app shell and routing
│   ├── components/               # UI components
│   │   ├── AuthView.tsx          # Login, signup, forgot/reset password
│   │   ├── AdminDashboard.tsx    # Admin panel
│   │   ├── ChatOverlay.tsx       # AI study assistant
│   │   ├── DailyGoal.tsx         # Daily goal widget
│   │   ├── Header.tsx            # Top bar
│   │   ├── LogoutModal.tsx       # Logout confirmation
│   │   ├── MyTasksView.tsx       # Full task view
│   │   ├── ProfileView.tsx       # Profile page
│   │   ├── ScheduleView.tsx      # Full schedule view
│   │   ├── SettingsView.tsx      # Settings and password change
│   │   ├── Sidebar.tsx           # Navigation
│   │   ├── StatisticsView.tsx    # Charts and stats
│   │   ├── SubjectFiles.tsx      # Folders and file upload
│   │   ├── TaskSection.tsx       # Dashboard tasks
│   │   └── Timetable.tsx         # Dashboard timetable
│   ├── services/
│   │   ├── authService.ts        # API client (auth, tasks, slots, files, admin)
│   │   └── geminiService.ts      # Gemini chat call
│   ├── public/                   # Logos and static files
│   ├── types.ts                  # Shared TypeScript types
│   └── vite.config.ts            # Dev server on port 3000
└── server/                       # Express backend
    ├── server.js                 # All API routes
    ├── models/
    │   ├── User.js               # User, bcrypt hashing, reset token fields
    │   ├── Task.js               # Task
    │   ├── StudySlot.js          # Study slot
    │   ├── Folder.js             # Folder and embedded files
    │   └── StudySession.js       # Study session
    ├── utils/emailService.js     # Nodemailer email templates
    └── .env.example              # Environment variable template
```

---

## Getting Started

### Prerequisites
- Node.js 18 or newer
- A MongoDB database (local MongoDB or MongoDB Atlas)
- A Gmail account with a Google **App Password** for reset and welcome emails
- A Google Gemini API key for the AI chat

### 1. Backend setup

```bash
cd server
npm install
```

Copy `server/.env.example` to `server/.env` and fill in the values:

```env
PORT=5000
MONGODB_URI=mongodb://localhost:27017/gyansync
JWT_SECRET=your_jwt_secret_key_here
CLIENT_URL=http://localhost:3000
EMAIL_USER=your-email@gmail.com
EMAIL_PASSWORD=your-16-character-app-password
GEMINI_API_KEY=your_gemini_api_key
```

Start the server:

```bash
npm run dev    # nodemon
# or
npm start
```

The API runs at `http://localhost:5000`.

### 2. Frontend setup

```bash
cd client
npm install
```

Set the API URL in `client/.env`:

```env
VITE_API_URL=http://localhost:5000
```

The client does not need a Gemini key. The server calls Gemini for the AI assistant.

Start the app:

```bash
npm run dev
```

The app runs at `http://localhost:3000`.

---

## Environment Variables

### Server (`server/.env`)
| Variable | Purpose |
|---|---|
| `PORT` | Server port (default `5000`) |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Secret used to sign login tokens. Use at least 32 random characters. |
| `CLIENT_URL` | App URL used in email links (for local work use `http://localhost:3000`) |
| `EMAIL_USER` | Gmail address that sends emails |
| `EMAIL_PASSWORD` | Gmail App Password (spaces are removed automatically) |
| `GEMINI_API_KEY` | Gemini API key. Keep it on the server only. |
| `GEMINI_MODEL` | Gemini model name (default `gemini-3-flash-preview`) |

### Client (`client/.env`)
| Variable | Purpose |
|---|---|
| `VITE_API_URL` | Base URL of the backend API |

---

## Password and Security Rules

- Password length: **8 to 128 characters**.
- Password must include a **letter**, a **number**, and a **special character**.
- This rule applies to sign up, password reset, and password change, on both the client and the server.
- Passwords are hashed with bcrypt before saving.
- Reset tokens are random 32-byte hex values. Only a SHA-256 hash is stored in the database. They expire after **15 minutes** and are cleared after a successful reset.
- A password reset or password change ends all older login sessions.
- Auth routes have per-IP rate limits: login (10 per 15 min), signup (10 per hour), reset request (5 per 15 min), reset password (10 per 15 min), change password (10 per 15 min), and AI chat (30 per min).
- `POST /api/auth/request-reset` returns `404` when the email is not in the database, and `500` when the email cannot be sent (the token is then cleared).
- Login tokens are sent as an `Authorization: Bearer` header and also as an httpOnly cookie. `POST /api/auth/logout-others` invalidates all older tokens.
- The AI assistant calls `POST /api/gemini` on the server. That route needs a logged-in user. The Gemini key stays on the server and is not included in the client build.

---

## API Overview

Base URL: `http://localhost:5000` (local) or the deployed server URL.

### Auth (`/api/auth`)
| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/signup` | No | Create a student account |
| POST | `/login` | No | Sign in and get a token |
| GET | `/me` | Yes | Get the current user |
| POST | `/logout` | Yes | Clear session data |
| POST | `/logout-others` | Yes | End sessions on other devices |
| POST | `/request-reset` | No | Check email exists and send a reset link |
| POST | `/reset-password` | No | Set a new password with a valid token |
| POST | `/change-password` | Yes | Change password for a signed-in user |
| PUT | `/profile` | Yes | Update profile fields |

### Tasks (`/api/tasks`)
| Method | Path | Description |
|---|---|---|
| GET | `/` | List your tasks |
| POST | `/` | Create a task |
| PUT | `/:id` | Update a task |
| DELETE | `/:id` | Delete a task |

### Study Slots (`/api/slots`)
| Method | Path | Description |
|---|---|---|
| GET | `/` | List your slots |
| POST | `/` | Create a slot |
| DELETE | `/:id` | Delete a slot |

### Folders and Files (`/api/folders`)
| Method | Path | Description |
|---|---|---|
| GET | `/` | List folders with files |
| POST | `/` | Create a folder |
| DELETE | `/:id` | Delete a folder |
| POST | `/:folderId/files` | Upload a file (multipart, field `file`) |
| GET | `/:folderId/files/:fileId` | Download a file |
| GET | `/:folderId/files/:fileId/preview` | Preview a file |
| DELETE | `/:folderId/files/:fileId` | Delete a file |

### Study Sessions and Statistics
| Method | Path | Description |
|---|---|---|
| POST | `/api/study-sessions/start` | Start a study session |
| POST | `/api/study-sessions/end` | End a session and save duration |
| GET | `/api/statistics?days=7` | Study statistics |
| GET | `/api/study-hours` | Total study hours and minutes |

### Admin
All routes need a signed-in admin user.

| Method | Path | Description |
|---|---|---|
| GET | `/api/admin/users` | List users (`page`, `limit`, `search`) |
| GET | `/api/admin/statistics` | Platform statistics |
| GET | `/api/admin/active-users` | Count of active users |
| POST | `/api/admin/register-student` | Create a student account |
| DELETE | `/api/admin/users/:id` | Delete a user |

### Other
| Method | Path | Description |
|---|---|---|
| GET | `/` | API health message |
| POST | `/api/gemini` | Gemini proxy placeholder (not implemented yet) |

---

## Email Setup

GyanSync sends password reset and welcome emails through Gmail SMTP (`smtp.gmail.com`, port 587).

1. Turn on 2-Step Verification on your Google account.
2. Open https://myaccount.google.com/apppasswords.
3. Create an App Password and put it in `EMAIL_PASSWORD` in `server/.env`.
4. Set `EMAIL_USER` to the same Gmail address.

If login fails with `535-5.7.8 Username and Password not accepted`, the App Password is wrong or revoked. Create a new one.

---

## Scripts

### Server
- `npm start` — run the server with Node.
- `npm run dev` — run the server with nodemon.

### Client
- `npm run dev` — start the Vite dev server on port 3000.
- `npm run build` — build for production.
- `npm run preview` — preview the production build.

---

## Deployment

- The client has `client/vercel.json` with a rewrite to `index.html`, so all paths such as `/reset`, `/forgot`, and `/admin` work on refresh.
- Set `VITE_API_URL` on the client host to the server URL.
- Set all server environment variables on the server host, including `CLIENT_URL`, `EMAIL_USER`, and `EMAIL_PASSWORD`.
- CORS on the server allows `http://localhost:3000` and `https://gyan-sync.vercel.app`. Update this list if the client URL changes.

---

## Notes and Known Limits

- Uploaded files are stored as base64 strings inside MongoDB documents. File uploads are limited to 10 MB and only common document, image, and text types are allowed. The JSON body limit is 5 MB. Large files can hit MongoDB document size limits.
- The `/api/gemini` backend route is a placeholder; the AI chat calls Gemini directly from the client.
- You need to create the first admin user directly in the database by setting `isAdmin: true`.
- Some older docs in the repo (`README_PASSWORD_RESET.md`, `server/EMAIL_SETUP.md`, `ARCHITECTURE.md`) may still mention a 24-hour token and the old 6-character password rule. This README describes the current behavior.
