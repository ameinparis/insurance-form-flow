// server.js — Auth + Quotations only
require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const axios = require("axios");
const multer = require("multer");
const upload = multer({ storage: multer.memoryStorage() });
const Papa = require("papaparse");
const XLSX = require("xlsx");
const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const jobs = {};
const crypto = require("crypto")
const app = express();
const PORT = process.env.PORT || 5002;
const emailTemplate = require("./emails/template");

/* Base URL for links that leave the backend and land on the frontend (password
   reset and account setup emails). Set APP_URL on Heroku to the live frontend,
   e.g. https://qmt.exclusivelife.co.bw. Trailing slashes are stripped so the
   path is always joined with exactly one separator. */
const LOCAL_APP_URL = "http://localhost:8080";
const getAppUrl = () => (process.env.APP_URL || LOCAL_APP_URL).replace(/\/+$/, "");
const appUrl = (path = "") => `${getAppUrl()}${path.startsWith("/") ? path : `/${path}`}`;


/* -------------------------- Core middleware -------------------------- */
const stagingOrigins = (process.env.STAGING_FRONTEND_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean)

app.use(cors({
  origin: [
    "http://localhost:3000",
    "http://localhost:5173",
    "http://localhost:8080",    
    process.env.FRONTEND_ORIGIN,   // e.g. https://app.exclusivelife.co.bw
    ...stagingOrigins, // staging / preview origins (comma-separated)
  ].filter(Boolean),
  credentials: true,
}));
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));


/* -------------------------- Database connect ------------------------- */
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error("Missing MONGODB_URI in .env"); process.exit(1);
}
mongoose.connect(MONGO_URI, { useNewUrlParser: true, useUnifiedTopology: true })
  .then(() => console.log("MongoDB connected"))
  .catch(err => { console.error("MongoDB error", err); process.exit(1); });

const httpServer = require("http").createServer(app)
const { Server } = require("socket.io")
const io = new Server(httpServer, {
  cors: {
    origin: [
      "http://localhost:3000",
      "http://localhost:5173",
      "http://localhost:8080",
      process.env.FRONTEND_ORIGIN,
      ...stagingOrigins,
    ].filter(Boolean),
    credentials: true,
  },
})

const connectedUsers = new Map()

const PY_CALC_BASE = (
  process.env.PY_CALC_URL || "http://13.247.66.8:5005"
).replace(/\/+$/, "")

io.use((socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split(" ")[1]
  if (!token) return next(new Error("Authentication error"))
  jwt.verify(token, process.env.JWT_SECRET, (err, payload) => {
    if (err) return next(new Error("Authentication error"))
    socket.user = payload
    next()
  })
})

io.on("connection", (socket) => {
  const userId = socket.user?.userId
  if (!userId) return

  const set = connectedUsers.get(userId) || new Set()
  set.add(socket.id)
  connectedUsers.set(userId, set)

  socket.on("approval:assign", (payload) => {
    const recipientId = payload?.recipientId
    if (!recipientId) return
    const targets = connectedUsers.get(recipientId)
    if (!targets?.size) return
    targets.forEach((id) => io.to(id).emit("notification:new", payload))
  })

  socket.on("approval:resolve", (payload) => {
    const recipientId = payload?.recipientId
    if (!recipientId) return
    const targets = connectedUsers.get(recipientId)
    if (!targets?.size) return
    targets.forEach((id) => io.to(id).emit("notification:new", payload))
  })

  socket.on("disconnect", () => {
    const set = connectedUsers.get(userId)
    if (set) {
      set.delete(socket.id)
      if (!set.size) connectedUsers.delete(userId)
    }
  })
})

httpServer.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`)
  if (!process.env.APP_URL) {
    console.warn(
      `[config] APP_URL is not set — password reset and set-password emails will link to ${getAppUrl()}. ` +
      `Set APP_URL to the live frontend URL (e.g. https://qmt.exclusivelife.co.bw).`
    )
  } else {
    console.log(`Frontend link base: ${getAppUrl()}`)
  }
})




/* ------------------------------- Models ------------------------------ */
// Organisation Schema
//
// An organisation groups users and determines which calculators they may use.
// Exactly one organisation is flagged as the Root Organisation; only the Root
// Organisation (and platform superusers) may hold "admin" users.
const organisationSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },

  code: {
    type: String,
    required: true,
    unique: true,
    uppercase: true,
    trim: true
  },

  parentOrganisationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Organisation",
    default: null
  },

  isRootOrganisation: {
    type: Boolean,
    default: false
  },

  // Calculators members of this organisation are allowed to run.
  allowedCalculators: {
    type: [String],
    enum: ["annuity", "funeral", "life-assurance", "individual-life"],
    default: []
  },

  isActive: {
    type: Boolean,
    default: true
  },

  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, { timestamps: true });

const Organisation = mongoose.model(
  "Organisation",
  organisationSchema
);

// Asset Manager schema
const assetManagerSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    default: "",
    trim: true
  },
  status: {
    type: String,
    enum: ["Active", "Inactive"],
    default: "Active"
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, { timestamps: true });

// Unique index on name (case-insensitive)
assetManagerSchema.index({ name: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });

const AssetManager = mongoose.model("AssetManager", assetManagerSchema);

// Asset Manager Fund schema
const assetManagerFundSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  type: {
    type: String,
    required: true,
    enum: ["Money Market", "Prudential", "Balanced", "Equity", "Fixed Income / Bond", "Other"]
  },
  code: {
    type: String,
    default: "",
    trim: true
  },
  risk: {
    type: String,
    required: true,
    enum: ["Low", "Low–Moderate", "Moderate", "Moderate–High", "High"],
    default: "Low"
  },
  description: {
    type: String,
    default: "",
    trim: true
  },
  status: {
    type: String,
    enum: ["Active", "Inactive"],
    default: "Active"
  },
  // Monthly administration fee % (decimal string, up to 6 dp); empty = not configured.
  monthlyAdminFeePct: {
    type: String,
    default: ""
  },
  assetManagerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "AssetManager",
    required: true,
    index: true
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, { timestamps: true });

const AssetManagerFund = mongoose.model("AssetManagerFund", assetManagerFundSchema);

const feeConfigSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: "global" },
  administrationFeePct: { type: String, default: "" },
  // Fixed BWP switch fee charged from the sixth switch per policy per calendar year; empty = not configured.
  switchFee: { type: String, default: "" },
}, { timestamps: true });
const FeeConfig = mongoose.models.FeeConfig || mongoose.model("FeeConfig", feeConfigSchema, "feeconfigs");

// Users Schema
const userSchema = new mongoose.Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String },
  firstName: { type: String, required: true, trim: true },
  lastName: { type: String, required: true, trim: true },
  role: { type: String, enum: ["user", "superuser", "admin"], default: "user" },
  status: {
    type: String,
    enum: ["pending", "active", "suspended"],
    default: "pending"
  },
  pendingExpiresAt: { type: Date, index: true },
  // Set when this user is assigned to an organisation. Null for superusers,
  // who are not scoped to any single organisation.
  organisationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organisation", index: true }
}, { timestamps: true });

userSchema.index({ pendingExpiresAt: 1 }, { expireAfterSeconds: 0 });

const User = mongoose.model("User", userSchema);

//token schema
const tokenSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  token: { type: String, required: true },
  type: {
    type: String,
    enum: ["password_setup", "password_reset"],
    required: true
  },
  email: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now }
});

// Index for faster lookups
tokenSchema.index({ token: 1, type: 1 });
tokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // Auto-delete expired

const Token = mongoose.model("Token", tokenSchema);

// Old schema (keep for compatibility)
 const quoteSchema = new mongoose.Schema({
  fullName: String,
  dateOfBirth: String,
  idNumber: String,
  contactNumber: String,
  email: String,
  singlePurchasePremium: Number,
  drawdown: Number,
  guaranteedAnnuity: Number,
  fundsRemaining: Number,
  annualRetirementEstimate: Number,
  frequency: String,
  disclaimerText: String,
  quoteId: String,
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  createdByName: String,
  ageAtStart: Number,
  guaranteedStartAge: Number,
  monthlyLifeAnnuity: Number,
  annualLifeAnnuity: Number,
  organisationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organisation", index: true }
}, { timestamps: true });
const Quote = mongoose.model("Quotations", quoteSchema);

// New schema
const newQuoteSchema = new mongoose.Schema({
  productType: {
    type: String,
    enum: ["Exclusive Annuity", "Exclusive Funeral", "Exclusive Life Assurance", "Individual Life Cover"],
    required: true
  },

  // xFlexible client field: individual OR corporate details allowed
  client: mongoose.Schema.Types.Mixed,

  // Dynamic payload → stores calculations/output from annuity or funeral models
  inputs: mongoose.Schema.Types.Mixed,
  outputs: mongoose.Schema.Types.Mixed,

  quoteId: { type: String, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  organisationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organisation", index: true },
  termsAndConditions: { type: String },
  medicalUnderwritingNotes: { type: String, default: "" },

}, { timestamps: true });
newQuoteSchema.index({ createdAt: -1 });
const Quotes = mongoose.model("Quotes", newQuoteSchema);

const clientSchema = new mongoose.Schema({
  clientNumber: { type: String, required: true, unique: true, index: true, trim: true },
  fullName: { type: String, required: true, trim: true },
  idNumber: { type: String, required: true, unique: true, index: true, trim: true },
  email: { type: String, lowercase: true, trim: true },
  contactNumber: { type: String, trim: true },
  dateOfBirth: String,
  status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE", index: true },
  createdFromPolicy: { type: String, default: null },
  createdFromQuote: { type: String, default: null },
}, { timestamps: true });

const Client = mongoose.models.Client || mongoose.model("Client", clientSchema, "clients");

// Audit Log Schema
const auditLogSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  userEmail: { type: String },
  userName: { type: String },
  action: {
    type: String,
    enum: [
      "USER_LOGIN",
      "USER_LOGOUT",
      "USER_CREATED",
      "QUOTE_CALCULATED",
      "QUOTE_SAVED",
      "QUOTE_DELETED",
      "USER_UPDATED",
      "PASSWORD_CHANGED",
      "PASSWORD_RESET",
      "ORGANISATION_CREATED",
      "FUNDS_CONFIRMED",
      "POLICY_ACTIVATED",
      "INTEREST_ON_DEPOSIT_RECORDED",
      "MONEY_MARKET_MONTHLY_RECORDED",
      "MONEY_MARKET_BULK_UPLOAD_PROCESSED",
      "MONTHLY_PROCESSING_RECORDED",
      "PRUDENTIAL_INVESTMENT_RETURN_RECORDED",
      "PRUDENTIAL_INVESTMENT_RETURN_BULK_SUMMARY",
      "INITIAL_UNITS_PURCHASED",
      "MARKET_PRICE_ADJUSTMENT_RECORDED",
      "SALARY_PAYMENT",
      "FEE_CONFIG_UPDATED",
      "FUND_SWITCH_RECORDED",
      "SUPPORTING_DOCUMENT_UPLOADED",
      "SUPPORTING_DOCUMENT_VIEWED",
    ],
    required: true
  },
  details: { type: String },
  metadata: { type: mongoose.Schema.Types.Mixed },
  ipAddress: { type: String },
  userAgent: { type: String }
}, { timestamps: true });

// Index for efficient querying
auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ userId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });

const AuditLog = mongoose.model("AuditLog", auditLogSchema);



/* ---------------------------- Auth helpers --------------------------- */
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error("Missing JWT_SECRET in .env"); process.exit(1);
}

const authenticateToken = (req, _res, next) => {
  const authHeader = req.headers["authorization"];
  const token = authHeader?.split(" ")[1];
  if (!token) return _res.status(401).json({ message: "No token provided" });

  jwt.verify(token, JWT_SECRET, (err, payload) => {
    if (err) return _res.status(401).json({ message: "Token expired or invalid" });
    req.user = payload; // { userId, role }
    next();
  });
};

/* Calculator access control middleware */
const requireCalculatorAccess = (calculatorKey) => {
  return async (req, res, next) => {
    try {
      const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
      if (!authUser) {
        return res.status(401).json({ message: "User not found" });
      }

      const requesterRole = String(authUser.role || "").toLowerCase();

      // Superuser: global access to all calculators
      if (requesterRole === "superuser") {
        return next();
      }

      // Admin and user: must have organisation
      if (!authUser.organisationId) {
        return res.status(400).json({ message: "User is not assigned to an organisation" });
      }

      // Load organisation and check allowedCalculators
      const org = await Organisation.findById(authUser.organisationId).select("allowedCalculators").lean();
      if (!org) {
        return res.status(404).json({ message: "Organisation not found" });
      }

      const allowed = org.allowedCalculators || [];
      if (!allowed.includes(calculatorKey)) {
        return res.status(403).json({ message: `Calculator '${calculatorKey}' not available for this organisation` });
      }

      next();
    } catch (e) {
      console.error("Calculator access check error:", e);
      res.status(500).json({ message: "Failed to verify calculator access" });
    }
  };
};

/**
 * Checks whether the authenticated user may access internal workflows
 * (policies, conversions, clients). Only superusers and root-organisation
 * members may access these endpoints. External organisation users are denied.
 * Returns { allowed: true, org } on success, or sends an error response.
 */
const requireRootOrgAccess = async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      res.status(401).json({ message: "User not found" });
      return undefined;
    }

    const requesterRole = String(authUser.role || "").toLowerCase();

    // Superuser: global access to internal workflows
    if (requesterRole === "superuser") {
      return { allowed: true, org: null };
    }

    // Must belong to an organisation
    if (!authUser.organisationId) {
      res.status(403).json({ message: "Forbidden: internal workflows require organisation membership" });
      return undefined;
    }

    const org = await Organisation.findById(authUser.organisationId).select("isRootOrganisation").lean();
    if (!org || !org.isRootOrganisation) {
      res.status(403).json({ message: "Forbidden: internal workflows are restricted to root organisation members" });
      return undefined;
    }

    return { allowed: true, org };
  } catch (e) {
    console.error("Root org access check error:", e);
    res.status(500).json({ message: "Failed to verify organisation access" });
    return undefined;
  }
};

/* ---------------------------- Audit Log Helper --------------------------- */
const logAudit = async ({ userId, userEmail, userName, action, details, metadata = {}, req }) => {
  try {
    const ipAddress = req?.headers["x-forwarded-for"] || req?.connection?.remoteAddress || "unknown";
    const userAgent = req?.headers["user-agent"] || "unknown";

    await AuditLog.create({
      userId,
      userEmail,
      userName,
      action,
      details,
      metadata,
      ipAddress,
      userAgent
    });
  } catch (error) {
    // Never throw - audit logging should never break the app
    console.error("Audit log error:", error.message);
  }
};




/* -------------------------- Email Helpers -------------------------- */

// Initialize SendGrid 
let sgMail;
if (process.env.SENDGRID_API_KEY) {
  sgMail = require('@sendgrid/mail');
  sgMail.setApiKey(process.env.SENDGRID_API_KEY);
} else {
  console.warn('SENDGRID_API_KEY not set. Email functionality disabled.');
}

const sendEmail = async ({ to, subject, templateData, textFallback, tracking = true }) => {
  if (!sgMail) return;

  const fromEmail =
    process.env.SENDGRID_FROM_EMAIL || "online@exclusivelife.co.bw";

  try {
    const html = emailTemplate(templateData);

    const sendOptions = {
      to,
      from: {
        email: fromEmail,
        name: process.env.SENDGRID_FROM_NAME || "Exclusive Life",
      },
      subject,
      html,
      text: textFallback || "",
    };

    // Per-message tracking settings: disable click/open tracking when requested
    // (e.g. for password-setup links so SendGrid does not rewrite the URL)
    if (!tracking) {
      sendOptions.tracking_settings = {
        click_tracking: { enable: false },
        open_tracking: { enable: false },
      };
    }

    await sgMail.send(sendOptions);
  } catch (err) {
    console.error("SendGrid email failed:", err?.response?.body || err);
    // IMPORTANT: do NOT throw
  }
};



const sendWelcomeEmail = async (email, firstName, token) => {
  const setupUrl = appUrl(`/auth/set-password?token=${token}`);

  await sendEmail({
    to: email,
    subject: "Welcome to Exclusive Life – Complete Your Account Setup",
    tracking: false,
    templateData: {
      greeting: `Hello ${firstName},`,
      message: `
        A request has been received to activate your Exclusive Life account.
      `,
      ctaText: "Set Password",
      ctaUrl: setupUrl,
      footerNote: `
        If you did not initiate this request, please contact support immediately.<br><br>
        Thank you,<br>
        Exclusive Life Team
      `,
    },
    textFallback: `Set your password: ${setupUrl}`,
  });
};

const sendPasswordChangedEmail = async (email, firstName) => {
  await sendEmail({
    to: email,
    subject: "Your Exclusive Life password was changed",
    templateData: {
      greeting: `Hello ${firstName},`,
      message: `
        This is a confirmation that your password was changed.
      `,
      footerNote: `
        If this wasn’t you, please reset your password immediately or contact support.<br><br>
        Exclusive Life Team
      `,
    },
  });
};


/** Create user (superuser or root organisation admin creates users from Team screen) */
app.post("/api/users/register", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const isSuperuser = requesterRole === "superuser";
    const isAdmin = requesterRole === "admin";

    if (!isSuperuser && !isAdmin) {
      return res.status(403).json({ message: "Forbidden: superuser or root organisation admin only" });
    }

    // Identify the requester's organisation for org admins (Root Admin gate)
    let requesterOrg = null;
    if (!isSuperuser) {
      if (!authUser.organisationId) {
        return res.status(400).json({ message: "Admin is not assigned to an organisation" });
      }
      requesterOrg = await Organisation.findById(authUser.organisationId).select("_id isRootOrganisation").lean();
      if (!requesterOrg) {
        return res.status(404).json({ message: "Organisation not found" });
      }
      if (!requesterOrg.isRootOrganisation) {
        return res.status(403).json({ message: "Forbidden: external organisation users cannot create users" });
      }
    }

    let { email, firstName, lastName, role, organisationId } = req.body;

    // Basic required fields
    if (!email || !firstName || !lastName) {
      return res.status(400).json({ message: "email, firstName, lastName are required" });
    }

    // Normalize input
    email = String(email).toLowerCase().trim();
    firstName = String(firstName).trim();
    lastName = String(lastName).trim();

    // Role validation
    const allowedRoles = ["user", "admin"];
    const rawRole = String(role || "").toLowerCase();
    if (rawRole === "superuser") {
      return res.status(403).json({ message: "Forbidden: cannot create super admin" });
    }
    role = allowedRoles.includes(rawRole) ? rawRole : "user";

    // Organisation assignment logic
    let finalOrganisationId = null;

    // Superuser: must target an organisation explicitly
    // Root Admin: may target any organisation, defaults to the root organisation
    const requestedOrganisationId = organisationId || (isSuperuser ? null : requesterOrg._id);
    if (!requestedOrganisationId) {
      return res.status(400).json({ message: "organisationId is required when creating admin or user as superuser" });
    }

    const targetOrg = await Organisation.findById(requestedOrganisationId).select("_id isRootOrganisation").lean();
    if (!targetOrg) {
      return res.status(400).json({ message: "Invalid organisationId" });
    }

    // Only the Root Organisation may hold admin users
    if (role === "admin" && !targetOrg.isRootOrganisation) {
      return res.status(403).json({ message: "Forbidden: external organisations can only have Advisors (role: user)" });
    }

    finalOrganisationId = targetOrg._id;

    const exists = await User.findOne({ email });
    if (exists) return res.status(400).json({ message: "User already exists" });

    // Generate a random temporary password
    const tempPassword = Math.random().toString(36).slice(-8) + "Aa1!";
    console.log(`Generated temp password for ${email}: ${tempPassword}`);

    const hash = await bcrypt.hash(tempPassword, 10);

    // Create user
    const user = await User.create({
      email,
      firstName,
      lastName,
      password: hash,
      role,
      status: "pending",
      pendingExpiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      organisationId: finalOrganisationId,
    });

    // Generate token for password setup
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    // Save token to database WITH userId
    await Token.create({
      userId: user._id,
      email: email.toLowerCase(),
      token,
      type: "password_setup",
      expiresAt
    });
    // Send welcome email
    let emailSent = false;
    if (process.env.SENDGRID_API_KEY) {
      const emailResult = await sendWelcomeEmail(email, firstName, token);
      emailSent = true;
      if (!emailSent) {
        console.warn(`Email sending failed for ${email}:`, emailResult.error);
      }
    } else {
      console.warn('No SENDGRID_API_KEY in .env - email not sent');
    }

    // Log user creation
    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "USER_CREATED",
      details: `New user ${email} created with role ${role}`,
      metadata: { newUserId: user._id, newUserEmail: email, newUserRole: role, organisationId: finalOrganisationId?.toString() },
      req
    });

    res.status(201).json({
      message: "User created successfully" + (emailSent ? " and welcome email sent" : ""),
      emailSent,
      user: {
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        status: user.status,
        organisationId: user.organisationId
      }
    });
  } catch (e) {
    console.error("Register error:", e);
    return res.status(500).json({
      message: "Error creating user",
      error: e?.message,
      stack: e?.stack,
    });
  }
});

// Get user details for set-password screen (by token)
app.get("/api/auth/password-setup/verify", async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.status(400).json({ message: "Missing token" });

    const t = await Token.findOne({ token, type: "password_setup" });
    if (!t) return res.status(400).json({ message: "Invalid token", expired: false });

    if (t.expiresAt < new Date()) {
      return res.status(400).json({ message: "Token expired", expired: true });
    }

    const user = await User.findById(t.userId).select("firstName lastName email status role");
    if (!user) return res.status(404).json({ message: "User not found" });

    return res.json({
      ok: true,
      user: {
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        status: user.status,
        role: user.role,
      },
    });
  } catch (e) {
    console.error("password-setup verify error:", e);
    return res.status(500).json({ message: "Failed to verify token" });
  }
});

// Set password using setup token
app.post("/api/auth/set-password", async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({ message: "Token and password are required" });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }

    const t = await Token.findOne({ token, type: "password_setup" });
    if (!t) {
      return res.status(400).json({ message: "Invalid token", expired: false });
    }

    if (t.expiresAt < new Date()) {
      return res.status(400).json({ message: "Token expired", expired: true });
    }

    const user = await User.findById(t.userId);
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Hash password
    const hash = await bcrypt.hash(password, 10);

    // Activate user
    user.password = hash;
    user.status = "active";
    await user.save();

    // Invalidate token
    await Token.deleteOne({ _id: t._id });

    // Log initial password setup
    await logAudit({
      userId: user._id,
      userEmail: user.email,
      userName: `${user.firstName} ${user.lastName}`,
      action: "PASSWORD_CHANGED",
      details: `User ${user.email} set their initial password and activated account`,
      req
    });

    const authToken = jwt.sign(
      { userId: user._id, role: user.role },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    return res.json({
      ok: true,
      token: authToken,
      message: "Password set successfully"
    });

  } catch (e) {
    console.error("Set password error:", e);
    return res.status(500).json({ message: "Failed to set password" });
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) return res.json({ ok: true });

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.json({ ok: true });

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await Token.create({
      userId: user._id,
      email: user.email,
      token,
      type: "password_reset",
      expiresAt,
    });

    const resetUrl = appUrl(`/auth/reset-password?token=${token}`);

    if (sgMail) {
      await sendEmail({
        to: user.email,
        subject: "Reset your Exclusive Life password",
        templateData: {
          greeting: `Hello ${user.email},`,
          message: `
      A request has been received to change the password for your Exclusive Life account.
    `,
          ctaText: "Reset Password",
          ctaUrl: resetUrl,
          footerNote: `
      If you did not initiate this request, please contact support immediately.<br><br>
      Exclusive Life Team
    `,
        },
        textFallback: `Reset your password: ${resetUrl}`,
      });

    }

    return res.json({ ok: true });
  } catch (e) {
    console.error("Forgot password error:", e);
    return res.json({ ok: true });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const { token, password } = req.body;

    if (!token || !password) {
      return res.status(400).json({ message: "Token and password are required" });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }

    const t = await Token.findOne({ token, type: "password_reset" });
    if (!t) return res.status(400).json({ message: "Invalid token" });

    if (t.expiresAt < new Date()) {
      return res.status(400).json({ message: "Token expired", expired: true });
    }

    const user = await User.findById(t.userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    // Hash and save the new password
    const hash = await bcrypt.hash(password, 10);
    user.password = hash;
    await user.save();

    // Send password change confirmation email
    await sendPasswordChangedEmail(user.email, user.firstName);

    // Delete the used token
    await Token.deleteOne({ _id: t._id });

    // Log password reset
    await logAudit({
      userId: user._id,
      userEmail: user.email,
      userName: `${user.firstName} ${user.lastName}`,
      action: "PASSWORD_RESET",
      details: `User ${user.email} reset their password`,
      req
    });

    return res.json({ ok: true, message: "Password reset successfully" });
  } catch (e) {
    console.error("Reset password error:", e);
    return res.status(500).json({ message: "Failed to reset password" });
  }
});

app.post("/api/auth/change-password", authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Missing fields" });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }

    const user = await User.findById(req.user.userId);
    if (!user) return res.status(404).json({ message: "User not found" });

    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) {
      return res.status(400).json({ message: "Current password is incorrect" });
    }

    // Hash and save the new password
    const hash = await bcrypt.hash(newPassword, 10);
    user.password = hash;
    await user.save();

    // Send password change confirmation email
    await sendPasswordChangedEmail(user.email, user.firstName);

    // Log password change
    await logAudit({
      userId: user._id,
      userEmail: user.email,
      userName: `${user.firstName} ${user.lastName}`,
      action: "PASSWORD_CHANGED",
      details: `User ${user.email} changed their password`,
      req
    });

    return res.json({ ok: true, message: "Password updated successfully" });
  } catch (e) {
    console.error("Change password error:", e);
    return res.status(500).json({ message: "Failed to change password" });
  }
});



/** Login */
app.post("/api/users/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: "User not found" });

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) return res.status(400).json({ message: "Invalid password" });

    if (user.status === "pending") {
      user.status = "active"
      user.pendingExpiresAt = undefined
      await user.save()
    }

    const token = jwt.sign({ userId: user._id.toString(), role: user.role }, JWT_SECRET);

    // Log successful login
    await logAudit({
      userId: user._id,
      userEmail: user.email,
      userName: `${user.firstName} ${user.lastName}`,
      action: "USER_LOGIN",
      details: `User ${user.email} logged in successfully`,
      req
    });

    const { password: _pw, ...safe } = user.toObject();
    res.json({ ...safe, token, userId: user._id.toString() });
  } catch (e) {
    console.error("Login error:", e);
    res.status(500).json({ message: "Error logging in" });
  }
});

/** Me — returns the authenticated user with their organisation context */
app.get("/api/users/me", authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId)
      .select("-password")
      .populate("organisationId", "name code isRootOrganisation allowedCalculators isActive")
      .lean();
    if (!user) return res.status(404).json({ message: "User not found" });

    const organisation = user.organisationId || null;
    res.json({
      ...user,
      organisation: organisation
        ? {
            _id: organisation._id,
            name: organisation.name,
            code: organisation.code,
            isRootOrganisation: organisation.isRootOrganisation,
            allowedCalculators: organisation.allowedCalculators || [],
            isActive: organisation.isActive,
          }
        : null,
    });
  } catch (e) {
    console.error("Me error:", e);
    res.status(500).json({ message: "Error fetching user" });
  }
});

/**
 * GET /api/organisations
 * List all organisations (superusers see all; admins see all).
 * External (non-root) admins are filtered by their own organisation context.
 */
app.get("/api/organisations", authenticateToken, async (_req, res) => {
  try {
    const requesterRole = String(_req.user?.role || "").toLowerCase();
    if (requesterRole !== "superuser" && requesterRole !== "admin") {
      return res.status(403).json({ message: "Forbidden: admin or superuser only" });
    }
    const orgs = await Organisation.find().sort({ createdAt: -1 }).lean();
    res.json(orgs);
  } catch (e) {
    console.error("List organisations error:", e);
    res.status(500).json({ message: "Failed to fetch organisations" });
  }
});

/**
 * POST /api/organisations
 * Create a new organisation. Superusers create freely; admins may only create
 * external organisations scoped to their own root organisation.
 */
app.post("/api/organisations", authenticateToken, async (req, res) => {
  try {
    const requesterRole = String(req.user?.role || "").toLowerCase();
    if (requesterRole !== "superuser" && requesterRole !== "admin") {
      return res.status(403).json({ message: "Forbidden: admin or superuser only" });
    }

    const { name, code, allowedCalculators, parentOrganisationId = null, isRootOrganisation = false } = req.body || {};

    if (!name || !code) {
      return res.status(400).json({ message: "name and code are required" });
    }

    const normalizedCode = String(code).toUpperCase().trim();

    // Validate allowedCalculators
    const allowedCalculatorsEnum = ["annuity", "funeral", "life-assurance", "individual-life"];
    const calculators = Array.isArray(allowedCalculators) ? allowedCalculators : [];
    const invalid = calculators.find((c) => !allowedCalculatorsEnum.includes(String(c)));
    if (invalid) {
      return res.status(400).json({
        message: `Invalid calculator "${invalid}". Must be one of: ${allowedCalculatorsEnum.join(", ")}`,
      });
    }

    // Check for duplicate code
    const existing = await Organisation.findOne({ code: normalizedCode });
    if (existing) {
      return res.status(400).json({ message: "An organisation with this code already exists" });
    }

    // Root admins cannot create another root organisation
    if (requesterRole !== "superuser" && isRootOrganisation) {
      return res.status(403).json({ message: "Forbidden: root organisation admin cannot create a root organisation" });
    }

    const orgData = {
      name: String(name).trim(),
      code: normalizedCode,
      allowedCalculators: calculators,
      createdBy: req.user.userId,
    };

    // Root organisation logic: only superusers can create root organisations
    if (requesterRole === "superuser") {
      orgData.isRootOrganisation = Boolean(isRootOrganisation);
      orgData.parentOrganisationId = parentOrganisationId || null;
    } else {
      // Admin: external organisation under their root
      const adminUser = await User.findById(req.user.userId).lean();
      const adminOrg = adminUser?.organisationId;
      if (!adminOrg) {
        return res.status(400).json({ message: "Admin must belong to an organisation to create child organisations" });
      }
      const rootOrg = await Organisation.findById(adminOrg).lean();
      if (!rootOrg?.isRootOrganisation) {
        return res.status(400).json({ message: "Admin must belong to a root organisation" });
      }
      orgData.isRootOrganisation = false;
      orgData.parentOrganisationId = adminOrg;
    }

    const org = await Organisation.create(orgData);

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "ORGANISATION_CREATED",
      details: `Organisation ${org.name} (${org.code}) created`,
      metadata: { orgId: org._id, orgName: org.name, orgCode: org.code },
      req,
    });

    res.status(201).json(org);
  } catch (e) {
    console.error("Create organisation error:", e);
    if (e.code === 11000) {
      return res.status(400).json({ message: "An organisation with this code already exists" });
    }
    res.status(500).json({ message: "Failed to create organisation" });
  }
});

/**
 * PUT /api/organisations/:id
 * Update an existing organisation. Superusers update any; root-org admins
 * update external (non-root) organisations only.
 */
app.put("/api/organisations/:id", authenticateToken, requireRootOrgAccess, async (req, res) => {
  try {
    const requesterRole = String(req.user?.role || "").toLowerCase();
    if (requesterRole !== "superuser" && requesterRole !== "admin") {
      return res.status(403).json({ message: "Forbidden: admin or superuser only" });
    }

    const org = await Organisation.findById(req.params.id);
    if (!org) return res.status(404).json({ message: "Organisation not found" });

    // Root-organisation admins may only manage non-root organisations
    if (requesterRole !== "superuser" && org.isRootOrganisation === true) {
      return res.status(403).json({ message: "Forbidden: cannot modify the root organisation" });
    }

    // Root admins cannot edit their own organisation
    if (requesterRole !== "superuser") {
      const requesterOrg = await Organisation.findById(req.user.organisationId).lean();
      if (requesterOrg && String(requesterOrg._id) === String(org._id)) {
        return res.status(403).json({ message: "Forbidden: cannot edit your own organisation" });
      }
    }

    const { name, code, allowedCalculators, isActive, isRootOrganisation, parentOrganisationId, createdBy } = req.body || {};

    // Immutable fields - cannot be changed via this endpoint (root admins only)
    if (requesterRole !== "superuser") {
      const immutableFields = ["isRootOrganisation", "parentOrganisationId", "createdBy"];
      const attempted = immutableFields.filter((f) => req.body?.[f] !== undefined);
      if (attempted.length > 0) {
        return res.status(403).json({ message: `Forbidden: cannot change ${attempted.join(", ")}` });
      }
    }

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) return res.status(400).json({ message: "name cannot be empty" });
      org.name = trimmed;
    }

    if (code !== undefined) {
      const normalizedCode = String(code).toUpperCase().trim();
      if (!normalizedCode) return res.status(400).json({ message: "code cannot be empty" });
      // Check for duplicate code (excluding current org)
      const existing = await Organisation.findOne({ code: normalizedCode, _id: { $ne: org._id } });
      if (existing) return res.status(400).json({ message: "An organisation with this code already exists" });
      org.code = normalizedCode;
    }

    if (allowedCalculators !== undefined) {
      const allowedCalculatorsEnum = ["annuity", "funeral", "life-assurance", "individual-life"];
      const calculators = Array.isArray(allowedCalculators) ? allowedCalculators : [];
      const invalid = calculators.find((c) => !allowedCalculatorsEnum.includes(String(c)));
      if (invalid) {
        return res.status(400).json({
          message: `Invalid calculator "${invalid}". Must be one of: ${allowedCalculatorsEnum.join(", ")}`,
        });
      }
      org.allowedCalculators = calculators;
    }

    if (isActive !== undefined) org.isActive = Boolean(isActive);

    // Only superusers can change root status
    if (requesterRole === "superuser" && isRootOrganisation !== undefined) {
      org.isRootOrganisation = Boolean(isRootOrganisation);
    }

    const updated = await org.save();

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "ORGANISATION_CREATED",
      details: `Organisation ${org.name} (${org.code}) updated`,
      metadata: { orgId: org._id, updates: { name, code, allowedCalculators, isActive, isRootOrganisation } },
      req,
    });

    res.json(updated);
  } catch (e) {
    console.error("Update organisation error:", e);
    if (e.code === 11000) {
      return res.status(400).json({ message: "An organisation with this code already exists" });
    }
    res.status(500).json({ message: "Failed to update organisation" });
  }
});

const { registerFundValuations } = require("./fundValuations.cjs");
const { protectFundDeletion, protectManagerDeletion, Valuation: FundValuation } = registerFundValuations({
  app, mongoose, authenticateToken, requireRootOrgAccess, User, AssetManager, AssetManagerFund,
  getPolicy: () => Policy,
});

/* ------------------- Investment Funding authorisation ------------------- */
// Stage 2: guard prepared for funding endpoints (Stage 3). Grants funding only;
// does not change requireRootOrgAccess, approvals or fund management.
const { canManageFunding, createFundingGuard } = require("./fundingAccess.cjs");
// Stage 3: one-time Funds Received confirmation (writes only PolicyFunding + audit log).
const { registerFundingConfirmation } = require("./fundingConfirmation.cjs");
const { PolicyFunding } = registerFundingConfirmation({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, logAudit,
});
// Read-only Initial Unit Purchase Preview (no purchases, activation or writes).
require("./purchasePreview.cjs").registerPurchasePreview({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, PolicyFunding, AssetManagerFund, Valuation: FundValuation,
});
// Phase 2: immutable initial unit purchases (writes only PolicyUnitPurchase + audit log).
const { PolicyUnitPurchase } = require("./unitPurchase.cjs").registerUnitPurchases({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, PolicyFunding, AssetManagerFund, Valuation: FundValuation, logAudit, AuditLog,
});
// Phase 3B: immutable market price adjustments (writes only PolicyMarketAdjustment + audit log).
require("./marketAdjustment.cjs").registerMarketAdjustments({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, PolicyFunding, PolicyUnitPurchase, Valuation: FundValuation, logAudit,
});
// Phase 3C: atomic monthly batches (writes only PolicyMonthlyBatch + audit log).
const { PolicyMonthlyBatch } = require("./monthlyProcessing.cjs").registerMonthlyProcessing({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, PolicyFunding, PolicyUnitPurchase, AssetManagerFund, FeeConfig, Valuation: FundValuation, logAudit,
});
// Phase 4A/4B: Money Market interest and monthly batches, each with audit in one database transaction.
const PolicyMoneyMarketBatch = require("./moneyMarketMonthly.cjs").getMoneyMarketBatchModel(mongoose);
const PolicySalaryPayment = require("./salaryPayment.cjs").getSalaryPaymentModel(mongoose);
const { PolicyInterestDeposit } = require("./interestDeposit.cjs").registerInterestDeposits({
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess, AuditLog,
  getPolicy: () => Policy, PolicyFunding, PolicyUnitPurchase, AssetManagerFund,
  PolicyMonthlyBatch, PolicyMarketAdjustment: mongoose.models.PolicyMarketAdjustment, PolicyMoneyMarketBatch,
  PolicySalaryPayment,
});
const mmMonthlyDeps = {
  app, mongoose, authenticateToken, User, Organisation, requireRootOrgAccess, AuditLog,
  getPolicy: () => Policy, PolicyFunding, PolicyUnitPurchase, AssetManagerFund, FeeConfig,
  PolicyMonthlyBatch, PolicyMarketAdjustment: mongoose.models.PolicyMarketAdjustment, PolicyMoneyMarketBatch,
  PolicyInterestDeposit: mongoose.models.PolicyInterestDeposit, PolicySalaryPayment,
};
const { persist: persistMoneyMarketBatch } = require("./moneyMarketMonthly.cjs").registerMoneyMarketMonthly(mmMonthlyDeps);
// Bulk Money Market monthly interest upload: same calculation and per-client atomic save as individual processing.
require("./moneyMarketBulk.cjs").registerMoneyMarketBulk({ ...mmMonthlyDeps, persist: persistMoneyMarketBatch,
  isValidId: (id) => mongoose.Types.ObjectId.isValid(id) });
// Prudential Investment Returns (bulk upload): one transaction per client (record + ledger head + audit); monthly first on shared dates.
const prudentialReturn = require("./prudentialReturn.cjs").registerPrudentialReturn({
  app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy: () => Policy });
require("./prudentialReturnBulk.cjs").registerPrudentialReturnBulk({
  app, authenticateToken, User, Organisation, AuditLog, getPolicy: () => Policy, AssetManagerFund, PolicyFunding, PolicyUnitPurchase,
  PolicyMarketAdjustment: mongoose.models.PolicyMarketAdjustment, PolicyMonthlyBatch, PolicyInvestmentReturn: prudentialReturn.PolicyInvestmentReturn,
  Head: prudentialReturn.Head, Valuation: FundValuation, persist: prudentialReturn.persist, isValidId: (id) => mongoose.Types.ObjectId.isValid(id) });
require("./salaryPayment.cjs").registerSalaryPayment({
  app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess,
  getPolicy: () => Policy, PolicySalaryPayment, PolicyUnitPurchase,
  AssetManagerFund, PolicyFunding, PolicyMarketAdjustment: mongoose.models.PolicyMarketAdjustment,
  PolicyMonthlyBatch, PolicyInterestDeposit: mongoose.models.PolicyInterestDeposit,
  PolicyMoneyMarketBatch, Quotes, holidays: null, isValidId: (id) => mongoose.Types.ObjectId.isValid(id),
});

// Fund switching: both legs, fee, yearly counter, signed form link and audit in one transaction.
require("./fundSwitch.cjs").registerFundSwitch({
  app, mongoose, authenticateToken, AuditLog, User, Organisation, requireRootOrgAccess, getPolicy: () => Policy,
  AssetManager, AssetManagerFund, PolicyFunding, PolicyUnitPurchase, PolicyMarketAdjustment: mongoose.models.PolicyMarketAdjustment,
  PolicyMonthlyBatch, PolicyInvestmentReturn: prudentialReturn.PolicyInvestmentReturn, PolicyInterestDeposit, PolicyMoneyMarketBatch,
  PolicySalaryPayment, Valuation: FundValuation, FeeConfig,
});

/** GET /api/funding/access — read-only: tells the UI whether the signed-in user may manage funding. */
app.get("/api/funding/access", authenticateToken, async (req, res) => {
  try {
    const user = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!user) return res.status(401).json({ message: "User not found" });
    const org = user.organisationId ? await Organisation.findById(user.organisationId).select("isRootOrganisation").lean() : null;
    res.json({ canManageFunding: canManageFunding(user.role, org?.isRootOrganisation === true) });
  } catch (e) {
    console.error("Funding access lookup error:", e);
    res.status(500).json({ message: "Failed to verify funding access" });
  }
});

/* -------------------------- Fee Configuration -------------------------- */
app.get("/api/fee-config", authenticateToken, async (req, res) => {
  try {
    const doc = await FeeConfig.findOne({ key: "global" }).lean();
    res.json({ administrationFeePct: doc?.administrationFeePct || "", switchFee: doc?.switchFee || "" });
  } catch (e) {
    console.error("Fetch fee config error:", e);
    res.status(500).json({ message: "Failed to fetch fee configuration" });
  }
});

app.put("/api/fee-config", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  const s = String(req.body?.administrationFeePct ?? "").trim();
  if (s !== "" && (!/^\d{1,3}(\.\d{1,6})?$/.test(s) || Number(s) > 100)) {
    return res.status(400).json({ message: "Administration fee must be between 0 and 100 with up to 6 decimals" });
  }
  const hasSwitchFee = req.body && Object.prototype.hasOwnProperty.call(req.body, "switchFee");
  const switchFee = String(req.body?.switchFee ?? "").trim();
  if (hasSwitchFee && switchFee !== "" && !/^\d{1,9}(\.\d{1,2})?$/.test(switchFee)) {
    return res.status(400).json({ message: "Switch fee must be a BWP amount with up to 2 decimals" });
  }
  const hasAdminFee = req.body && Object.prototype.hasOwnProperty.call(req.body, "administrationFeePct");

  try {
    const doc = await FeeConfig.findOneAndUpdate(
      { key: "global" },
      { $set: { ...(hasAdminFee ? { administrationFeePct: s } : {}), ...(hasSwitchFee ? { switchFee } : {}) } },
      { upsert: true, new: true }
    );
    await logAudit({
      userId: req.user.userId, userEmail: req.user.email, userName: req.user.name,
      action: "FEE_CONFIG_UPDATED",
      details: [hasAdminFee && `Administration fee changed to ${s || "not set"}%`, hasSwitchFee && `Switch fee changed to ${switchFee ? `BWP ${switchFee}` : "not set"}`].filter(Boolean).join("; "),
      metadata: { ...(hasAdminFee ? { administrationFeePct: s } : {}), ...(hasSwitchFee ? { switchFee } : {}) }, req,
    });
    res.json({ administrationFeePct: doc.administrationFeePct || "" });
  } catch (e) {
    console.error("Update fee config error:", e);
    res.status(500).json({ message: "Failed to update fee configuration" });
  }
});

/* -------------------------- Asset Managers -------------------------- */

/**
 * GET /api/asset-managers
 * List all asset managers. Superusers and root-organisation admins only.
 */
app.get("/api/asset-managers", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  try {
    const managers = await AssetManager.find().sort({ createdAt: -1 }).lean();
    res.json(managers);
  } catch (e) {
    console.error("List asset managers error:", e);
    res.status(500).json({ message: "Failed to fetch asset managers" });
  }
});

/**
 * POST /api/asset-managers
 * Create a new asset manager. Superusers and root-organisation admins only.
 */
app.post("/api/asset-managers", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  try {
    const { name, description, status } = req.body || {};

    if (!name || !name.trim()) {
      return res.status(400).json({ message: "Asset manager name is required" });
    }

    // Check for duplicate name (case-insensitive)
    const existing = await AssetManager.findOne({
      name: new RegExp(`^${name.trim()}$`, "i")
    });
    if (existing) {
      return res.status(400).json({ message: "An asset manager with this name already exists" });
    }

    const manager = await AssetManager.create({
      name: name.trim(),
      description: (description || "").trim(),
      status: status || "Active",
      createdBy: req.user.userId,
    });

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "ASSET_MANAGER_CREATED",
      details: `Asset manager ${manager.name} created`,
      metadata: { managerId: manager._id, managerName: manager.name },
      req,
    });

    res.status(201).json(manager);
  } catch (e) {
    console.error("Create asset manager error:", e);
    if (e.code === 11000) {
      return res.status(400).json({ message: "An asset manager with this name already exists" });
    }
    res.status(500).json({ message: "Failed to create asset manager" });
  }
});

/**
 * Validate MongoDB ObjectId from route param.
 * Returns true if valid, false if invalid (and sends 400 response).
 */
const validateObjectId = (req, res, paramName = "id") => {
  if (!mongoose.Types.ObjectId.isValid(req.params[paramName])) {
    res.status(400).json({ message: "Invalid ID format" });
    return false;
  }
  return true;
};

/**
 * PUT /api/asset-managers/:id
 * Update an existing asset manager. Superusers and root-organisation admins only.
 */
app.put("/api/asset-managers/:id", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res)) return;

  try {
    const { name, description, status } = req.body || {};

    const manager = await AssetManager.findById(req.params.id);
    if (!manager) return res.status(404).json({ message: "Asset manager not found" });

    if (name !== undefined) {
      const trimmed = name.trim();
      if (!trimmed) return res.status(400).json({ message: "name cannot be empty" });
      const existing = await AssetManager.findOne({
        _id: { $ne: req.params.id },
        name: new RegExp(`^${trimmed}$`, "i")
      });
      if (existing) return res.status(400).json({ message: "An asset manager with this name already exists" });
      manager.name = trimmed;
    }

    if (description !== undefined) manager.description = description.trim();
    if (status !== undefined) manager.status = status;

    const updated = await manager.save();
    res.json(updated);
  } catch (e) {
    console.error("Update asset manager error:", e);
    if (e.code === 11000) {
      return res.status(400).json({ message: "An asset manager with this name already exists" });
    }
    res.status(500).json({ message: "Failed to update asset manager" });
  }
});

/**
 * DELETE /api/asset-managers/:id
 * Delete an asset manager. Superusers and root-organisation admins only.
 */
app.delete("/api/asset-managers/:id", authenticateToken, protectManagerDeletion, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res)) return;

  try {
    const manager = await AssetManager.findByIdAndDelete(req.params.id);
    if (!manager) return res.status(404).json({ message: "Asset manager not found" });

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "ASSET_MANAGER_DELETED",
      details: `Asset manager ${manager.name} deleted`,
      metadata: { managerId: manager._id, managerName: manager.name },
      req,
    });

    res.json({ message: "Asset manager deleted" });
  } catch (e) {
    console.error("Delete asset manager error:", e);
    res.status(500).json({ message: "Failed to delete asset manager" });
  }
});

/* -------------------------- Asset Manager Funds -------------------------- */

/**
 * GET /api/asset-managers/:managerId/funds
 * List all funds for a specific asset manager.
 */
app.get("/api/asset-managers/:managerId/funds", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res, "managerId")) return;

  try {
    const funds = await AssetManagerFund.find({ assetManagerId: req.params.managerId }).sort({ createdAt: -1 }).lean();
    res.json(funds);
  } catch (e) {
    console.error("List funds error:", e);
    res.status(500).json({ message: "Failed to fetch funds" });
  }
});

/**
 * GET /api/asset-managers/funds
 * List all funds with their asset manager names.
 * Requires superuser or root-organisation admin.
 */
app.get("/api/asset-managers/funds", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  try {
    const funds = await AssetManagerFund.find()
      .populate("assetManagerId", "name")
      .sort({ createdAt: -1 })
      .lean();
    res.json(funds);
  } catch (e) {
    console.error("List all funds error:", e);
    res.status(500).json({ message: "Failed to fetch funds" });
  }
});

/**
 * POST /api/asset-managers/:managerId/funds
 * Create a new fund under an asset manager.
 */
// Validates a monthly admin fee % as an exact decimal string (0–100, max 6 dp).
const parseAdminFeePct = (v) => {
  if (v === undefined) return { skip: true };
  const s = String(v ?? "").trim();
  if (s === "") return { value: "" };
  if (!/^\d{1,3}(\.\d{1,6})?$/.test(s) || Number(s) > 100) return { error: "Monthly administration fee must be between 0 and 100 with up to 6 decimals" };
  return { value: s };
};
app.post("/api/asset-managers/:managerId/funds", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res, "managerId")) return;

  try {
    const { name, type, code, risk, description, status } = req.body || {};
    const fee = parseAdminFeePct(req.body?.monthlyAdminFeePct);
    if (fee.error) return res.status(400).json({ message: fee.error });

    if (!name || !name.trim()) {
      return res.status(400).json({ message: "Fund name is required" });
    }

    // Verify the asset manager exists
    const manager = await AssetManager.findById(req.params.managerId);
    if (!manager) return res.status(404).json({ message: "Asset manager not found" });

    // Check for duplicate fund name (case-insensitive, trimmed) under this manager
    const trimmedName = name.trim();
    const existingFund = await AssetManagerFund.findOne({
      assetManagerId: req.params.managerId,
      name: { $regex: new RegExp(`^${trimmedName}$`, "i") }
    });
    if (existingFund) {
      return res.status(400).json({ message: "A fund with this name already exists" });
    }

    const fund = await AssetManagerFund.create({
      name: name.trim(),
      type: type || "Other",
      code: (code || "").trim(),
      risk: risk || "Low",
      description: (description || "").trim(),
      status: status || "Active",
      monthlyAdminFeePct: fee.skip ? "" : fee.value,
      assetManagerId: req.params.managerId,
      createdBy: req.user.userId,
    });

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "FUND_CREATED",
      details: `Fund ${fund.name} created under asset manager ${manager.name}`,
      metadata: { fundId: fund._id, fundName: fund.name, assetManagerId: req.params.managerId, monthlyAdminFeePct: fund.monthlyAdminFeePct },
      req,
    });

    res.status(201).json(fund);
  } catch (e) {
    console.error("Create fund error:", e);
    res.status(500).json({ message: "Failed to create fund" });
  }
});

/**
 * PUT /api/asset-managers/:managerId/funds/:fundId
 * Update an existing fund.
 */
app.put("/api/asset-managers/:managerId/funds/:fundId", authenticateToken, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res, "managerId")) return;
  if (!validateObjectId({ params: { id: req.params.fundId } }, res, "id")) return;

  try {
    const { name, type, code, risk, description, status } = req.body || {};

    const fund = await AssetManagerFund.findOne({
      _id: req.params.fundId,
      assetManagerId: req.params.managerId
    });
    if (!fund) return res.status(404).json({ message: "Fund not found" });

    if (type !== undefined && type !== fund.type && await PolicyInterestDeposit.exists({ fundId: String(fund._id) })) {
      return res.status(409).json({ message: "This fund has interest history. Its classification cannot be changed here." });
    }
    if (name !== undefined) {
      const trimmed = name.trim();
      if (!trimmed) return res.status(400).json({ message: "name cannot be empty" });
      fund.name = trimmed;
    }
    if (type !== undefined) fund.type = type;
    if (code !== undefined) fund.code = code.trim();
    if (risk !== undefined) fund.risk = risk;
    if (description !== undefined) fund.description = description.trim();
    if (status !== undefined) fund.status = status;
    const fee = parseAdminFeePct(req.body?.monthlyAdminFeePct);
    if (fee.error) return res.status(400).json({ message: fee.error });
    const previousFee = fund.monthlyAdminFeePct || "";
    if (!fee.skip) fund.monthlyAdminFeePct = fee.value;

    const updated = await fund.save();
    if (!fee.skip && previousFee !== fee.value) {
      await logAudit({
        userId: req.user.userId, userEmail: req.user.email, userName: req.user.name,
        action: "FUND_ADMIN_FEE_CHANGED",
        details: `Monthly administration fee for ${fund.name} changed from ${previousFee || "not set"}% to ${fee.value || "not set"}%`,
        metadata: { fundId: fund._id, previous: previousFee, replacement: fee.value }, req,
      });
    }
    res.json(updated);
  } catch (e) {
    console.error("Update fund error:", e);
    res.status(500).json({ message: "Failed to update fund" });
  }
});

/**
 * DELETE /api/asset-managers/:managerId/funds/:fundId
 * Delete a fund.
 */
app.delete("/api/asset-managers/:managerId/funds/:fundId", authenticateToken, protectFundDeletion, async (req, res) => {
  const access = await requireRootOrgAccess(req, res);
  if (!access) return;

  if (!validateObjectId(req, res, "managerId")) return;
  if (!validateObjectId({ params: { id: req.params.fundId } }, res, "id")) return;

  try {
    const fund = await AssetManagerFund.findOneAndDelete({
      _id: req.params.fundId,
      assetManagerId: req.params.managerId
    });
    if (!fund) return res.status(404).json({ message: "Fund not found" });

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "FUND_DELETED",
      details: `Fund ${fund.name} deleted`,
      metadata: { fundId: fund._id, fundName: fund.name, assetManagerId: req.params.managerId },
      req,
    });

    res.json({ message: "Fund deleted" });
  } catch (e) {
    console.error("Delete fund error:", e);
    res.status(500).json({ message: "Failed to delete fund" });
  }
});

/** Annuity calculator proxy → Python */
app.post("/api/annuity", authenticateToken, requireCalculatorAccess("annuity"), async (req, res) => {
  try {
    const PY_URL = `${PY_CALC_BASE}/annuity/calculate`;
    const { data } = await axios.post(PY_URL, req.body);
    res.json(data);
  } catch (e) {
    console.error("Annuity proxy error:", e.response?.data || e.message);
    res.status(500).json({ message: "Failed to calculate" });
  }
});

/** Create quote (formerly /api/save-quote) */
app.post("/api/quotes", authenticateToken, async (req, res) => {
  try {
    // Fetch authenticated user to determine organisation visibility
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();

    if (requesterRole === "superuser") {
      return res.status(403).json({ message: "Super Admin must create quotations within an organisation workspace" });
    }

    const organisationId = authUser.organisationId;
    if (!organisationId) {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);

    const start = new Date(`${now.getFullYear()}-01-01T00:00:00Z`);
    const end = new Date(`${now.getFullYear()}-12-31T23:59:59Z`);
    const count = await Quote.countDocuments({ createdAt: { $gte: start, $lte: end } });

    const next = String(count + 1).padStart(4, "0");
    const quoteId = `EXQ-${next}/${yy}`;

    const quote = await Quote.create({
      ...req.body,
      quoteId,
      createdBy: req.user.userId,
      createdByName: req.body.createdByName,
      organisationId,
    });

    // Log quote saved
    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "QUOTE_SAVED",
      details: `Legacy quote saved with ID ${quoteId}`,
      metadata: { quoteId, quote: req.body },
      req
    });

    res.status(201).json({ message: "Quote saved", quoteId, quote });
  } catch (e) {
    console.error("Save quote error:", e);
    res.status(500).json({ message: "Failed to save quote" });
  }
});

// (compat alias if your frontend still calls /api/save-quote)
app.post("/api/save-quote", authenticateToken, async (req, res) => {
  req.url = "/api/quotes";  // forward internally
  app._router.handle(req, res, () => { });
});

/** List quotes */
app.get("/api/quotes", authenticateToken, async (_req, res) => {
  try {
    const authUser = await User.findById(_req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? {}
      : { organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const quotes = await Quote.find(query)
      .sort({ createdAt: -1 })
      .populate("createdBy", "firstName lastName email");
    res.json(quotes);
  } catch (e) {
    console.error("List quotes error:", e);
    res.status(500).json({ message: "Failed to fetch quotes" });
  }
});

/** Get quote by id */
app.get("/api/quotes/:id", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const q = await Quote.findOne(query);
    if (!q) return res.status(404).json({ message: "Quote not found" });
    res.json(q);
  } catch (e) {
    console.error("Get quote error:", e);
    res.status(500).json({ message: "Failed to fetch quote" });
  }
});

/** Delete quote by id */
app.delete("/api/quotes/:id", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const q = await Quote.findOneAndDelete(query);
    if (!q) return res.status(404).json({ message: "Quote not found" });

    // Log quote deletion
    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "QUOTE_DELETED",
      details: `Legacy quote ${q.quoteId} deleted`,
      metadata: { quoteId: q.quoteId },
      req
    });

    res.json({ message: "Quote deleted successfully", id: req.params.id });
  } catch (e) {
    console.error("Delete quote error:", e);
    res.status(500).json({ message: "Failed to delete quote" });
  }
});




/** ----------------- NEW QUOTES (scalable design) ----------------- */

/** Annuity calculator proxy → Python */
app.post("/api/quotes/calculate-annuity", authenticateToken, requireCalculatorAccess("annuity"), async (req, res) => {
  try {
    const PY_URL = `${PY_CALC_BASE}/annuity/calculate`;
    const { data } = await axios.post(PY_URL, req.body);

    // Log quote calculation
    await logAudit({
      userId: req.user?.userId,
      userEmail: req.user?.email,
      userName: req.user?.name,
      action: "QUOTE_CALCULATED",
      details: `Annuity quote calculated`,
      metadata: { productType: "Exclusive Annuity", inputs: req.body },
      req
    });

    res.json(data);
  } catch (e) {
    console.error("Annuity proxy error:", e.response?.data || e.message);
    res.status(500).json({ message: "Failed to calculate annuity" });
  }
});

/** Funeral calculator proxy → Python */

app.post("/api/quotes/calculate-funeral", authenticateToken, requireCalculatorAccess("funeral"), upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Missing file" });

    // Step 1: Parse uploaded file
    const buffer = req.file.buffer;
    const fileName = req.file.originalname.toLowerCase();

    let rows = [];
    if (fileName.endsWith(".csv")) {
      const csvText = buffer.toString("utf8");
      const parsed = Papa.parse(csvText, { header: true });
      rows = parsed.data.filter(r => Object.values(r).some(Boolean));
    } else if (fileName.endsWith(".xlsx") || fileName.endsWith(".xls")) {
      const workbook = XLSX.read(buffer, { type: "buffer" });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
    } else {
      return res.status(400).json({ message: "Unsupported file type" });
    }

    // Step 2: Map members
    const members = rows.map(row => ({
      memberNumber: row["Member Number"] || row["Member number"] || "",
      surname: row["Member Surname"] || row["Surname"] || "",
      firstName: row["First Name"] || row["Firstname"] || "",
      dob:
        row["Date of Birth"] ??
        row["DOB"] ??
        row["Dob"] ??
        row["Date of birth"] ??
        row["Date Of Birth"] ??
        "",
      relationship: row["Relationship"],
      gender: row["Gender"],
      coverAmount: parseFloat(row["Sum assured"] || row["Sum Assured"] || 0),
      premium: 0,
      age: 0,
    }));


    // Step 3: Extract form fields from body
    const inputs = req.body;

    // Step 4: Send to Python for processing
    const PY_URL = `${PY_CALC_BASE}/funeral/calculate`;
    const { data } = await axios.post(PY_URL, { members, inputs });

    // Log quote calculation
    await logAudit({
      userId: req.user?.userId,
      userEmail: req.user?.email,
      userName: req.user?.name,
      action: "QUOTE_CALCULATED",
      details: `Funeral quote calculated for ${inputs.schemeName || inputs.societyName || "Unknown"}`,
      metadata: { productType: "Exclusive Funeral", memberCount: members.length, inputs },
      req
    });

    // Step 5: Return the result
    res.status(200).json({
      message: "Quotation calculated successfully",
      result: data.output || {},
    });

  } catch (e) {
    console.error("Funeral parse error:", e);
    res.status(500).json({ message: "Failed to process funeral quote", error: e.message });
  }
});

 


/** ---------------- NEW FUNERAL JOB SYSTEM: START JOB ---------------- */
app.post("/api/quotes/funeral/start", authenticateToken, upload.single("file"), (req, res) => {
  const jobId = uuidv4();

  if (!req.file) {
    return res.status(400).json({ message: "Missing file" });
  }

  // Extract form fields (everything except file)
  const formData = req.body;

  jobs[jobId] = {
    status: "queued",
    progress: 0,
    message: "Waiting to begin calculation...",
    result: null,
    error: null,

    // Store raw data for worker
    fileBuffer: req.file.buffer,
    fileName: req.file.originalname.toLowerCase(),
    formData: formData,
  };

  console.log("Funeral job created:", jobId);

  res.json({ jobId });
});


/** ---------------- FUNERAL JOB STATUS CHECK ---------------- */
app.get("/api/quotes/funeral/status/:jobId", authenticateToken, (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) return res.status(404).json({ message: "Job not found" });

  res.json(job);
});

/** ---------------- FUNERAL JOB WORKER LOOP ---------------- */
async function processFuneralJobs() {
  for (const [jobId, job] of Object.entries(jobs)) {
    if (job.status !== "queued") continue;

    console.log("Starting funeral job:", jobId);
    job.status = "processing";
    job.progress = 5;
    job.message = "Starting funeral quotation...";

    try {
      const { fileBuffer, fileName, formData } = job;
      if (!fileBuffer) {
        job.status = "error";
        job.error = "Missing file buffer";
        continue;
      }

      // ---------------- Parse File ----------------
      job.progress = 15;
      job.message = "Reading uploaded member file...";

      let rows = [];

      if (fileName.endsWith(".csv")) {
        const csv = fileBuffer.toString("utf8");
        const parsed = Papa.parse(csv, { header: true });
        rows = parsed.data.filter((r) => Object.values(r).some(Boolean));
      } else if (fileName.endsWith(".xlsx") || fileName.endsWith(".xls")) {
        const workbook = XLSX.read(fileBuffer, { type: "buffer" });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      } else {
        job.status = "error";
        job.error = "Unsupported file type";
        continue;
      }
      console.log("Parsed headers:", rows[0] ? Object.keys(rows[0]) : []);
      const headers = rows[0] ? Object.keys(rows[0]).map(h => String(h).trim()) : [];
      const hasAnyKnownHeader =
        headers.includes("Member Number") ||
        headers.includes("Member number") ||
        headers.includes("Surname") ||
        headers.includes("Member Surname") ||
        headers.includes("First Name") ||
        headers.includes("DOB") ||
        headers.includes("Date of Birth");

      if (!hasAnyKnownHeader) {
        job.status = "error";
        job.error = "Invalid template: missing header row. Please use the provided template with headers (Member Number, Surname, First Name, DOB/Date of Birth, Relationship, Gender, Sum Assured).";
        job.progress = 0;
        job.message = "Validation failed";
        continue;
      }

      job.progress = 30;
      job.message = "Validating and cleaning member data...";

      // ---------------- Map members ----------------
      const members = rows.map((row) => ({
        memberNumber: row["Member Number"] || row["Member number"] || "",
        surname: row["Member Surname"] || row["Surname"] || "",
        firstName: row["First Name"] || row["Firstname"] || "",
        dob:
          row["Date of Birth"] ??
          row["DOB"] ??
          row["Dob"] ??
          row["Date of birth"] ??
          row["Date Of Birth"] ??
          "",
        relationship: row["Relationship"],
        gender: row["Gender"],
        coverAmount: parseFloat(row["Sum assured"] || row["Sum Assured"] || 0),
        premium: 0,
        age: 0,
      }));

      // ✅ FAIL FAST: ensure DOB exists
      const missingDob = members.filter(m => !m.dob || String(m.dob).trim() === "").length;
      if (missingDob > 0) {
        job.status = "error";
        job.error = `Member file invalid: ${missingDob} members missing DOB (check headers: DOB vs Date of Birth)`;
        job.progress = 0;
        job.message = "Validation failed";
        continue;
      }

      job.progress = 50;
      job.message = "Preparing data for Excel model...";

      // ---------------- CALL PYTHON (long-running) ----------------
      job.progress = 60;
      job.message = "Running Excel pricing model...";

      // 🔁 Smooth progress while Python is working
      let smoothingTimer = setInterval(() => {
        if (job.status !== "processing") {
          clearInterval(smoothingTimer);
          return;
        }
        // creep slowly towards 95% while waiting
        if (job.progress < 95) {
          job.progress += 1;
        }
      }, 1000); // every second

      try {
        const PY_URL = `${PY_CALC_BASE}/funeral/calculate`;

        // VALIDATE required form fields before Python/Excel
        const required = [
          "profitTarget",
          "societyName",
          "asAndWhenCommission",
          "schemeType",
          "maxExtendedFamilyMembers",
          "maxAgeChildren",
          "coverLevelType",
          "principalMemberCover",
        ];

        const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";
        const missing = required.filter((k) => isBlank(formData?.[k]));

        if (missing.length) {
          clearInterval(smoothingTimer);
          job.status = "error";
          job.error = `Missing required fields: ${missing.join(", ")}`;
          job.progress = 0;
          job.message = "Validation failed";
          continue;
        }

        const { data } = await axios.post(PY_URL, { members, inputs: formData });

        clearInterval(smoothingTimer);

        job.progress = 100;
        job.status = "done";
        job.message = "Calculation completed successfully";
        job.result = data.output || {};

        console.log("Funeral job completed:", jobId);
      } catch (err) {
        clearInterval(smoothingTimer);
        console.error("Worker error (Python):", err);
        job.status = "error";
        job.error = err.message || "Python calculation failed";
      }
    } catch (err) {
      console.error("Worker error:", err);
      job.status = "error";
      job.error = err.message || "Unexpected error";
    }
  }
}

setInterval(processFuneralJobs, 1000);




/** Life Assurance calculator proxy → Python */
app.post("/api/quotes/calculate-assurance", authenticateToken, requireCalculatorAccess("life-assurance"), async (req, res) => {
  try {
    const PY_URL = `${PY_CALC_BASE}/assurance/calculate`;
    const { data } = await axios.post(PY_URL, req.body);

    // Log quote calculation
    await logAudit({
      userId: req.user?.userId,
      userEmail: req.user?.email,
      userName: req.user?.name,
      action: "QUOTE_CALCULATED",
      details: `Life Assurance quote calculated`,
      metadata: { productType: "Exclusive Life Assurance", inputs: req.body },
      req
    });

    res.status(200).json({
      message: "Life Assurance quotation calculated successfully",
      result: data.output || {},
    });
  } catch (e) {
    console.error("Life Assurance proxy error:", e.response?.data || e.message);
    res.status(500).json({ message: "Failed to calculate Life Assurance" });
  }
});


/** Individual Life Cover calculator proxy → Python (Excel sheet) */
app.post("/api/quotes/calculate-individual-life", authenticateToken, requireCalculatorAccess("individual-life"), async (req, res) => {
  try {

    const PY_URL = `${PY_CALC_BASE}/individual/calculate`;

    const { data } = await axios.post(PY_URL, req.body, {
      headers: { "Content-Type": "application/json" },
      timeout: 120000,
    });

    // Log quote calculation
    await logAudit({
      userId: req.user?.userId,
      userEmail: req.user?.email,
      userName: req.user?.name,
      action: "QUOTE_CALCULATED",
      details: `Individual Life Cover quote calculated`,
      metadata: { productType: "Individual Life Cover", inputs: req.body },
      req
    });

    // Pass through Python result
    return res.status(200).json({
      message: "Individual Life Cover quotation calculated successfully",
      result: data.output || {},
      ok: data.ok ?? true,
    });
  } catch (e) {
    console.error("Individual Life Cover proxy error:", e.response?.data || e.message);
    return res.status(500).json({
      message: "Failed to calculate Individual Life Cover",
      error: e.response?.data || e.message,
    });
  }
});





// Create a new quote
app.post("/api/new-quotes", authenticateToken, async (req, res) => {
  try {
    // Fetch authenticated user from MongoDB to get their organisationId
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();

    if (requesterRole === "superuser") {
      return res.status(403).json({ message: "Super Admin must create quotations within an organisation workspace" });
    }

    // Admin or user - must have organisationId
    const organisationId = authUser.organisationId;
    if (!organisationId) {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const START_NUMBER = 140;
    const start = new Date(`${now.getFullYear()}-01-01T00:00:00Z`);
    const end = new Date(`${now.getFullYear()}-12-31T23:59:59Z`);

    const count = await Quotes.countDocuments({
      createdAt: { $gte: start, $lte: end },
      quoteId: { $regex: /^EXQ-/ },
    });

    const next = String(START_NUMBER + count).padStart(4, "0");
    const quoteId = `EXQ-${next}/${yy}`;

    // ✅ Step 2: Validation logic based on productType
    const { productType, client } = req.body;

    if (productType === "Exclusive Funeral") {
      if (!client?.companyName || !client?.registrationNumber || !client?.companyEmail) {
        return res.status(400).json({
          message: "Missing companyName, registrationNumber, or companyEmail for funeral quote",
        });
      }
    } else if (productType === "Exclusive Annuity") {
      if (!client?.fullName || !client?.idNumber || !client?.email) {
        return res.status(400).json({
          message: "Missing fullName, ID number, or email for annuity quote",
        });
      }
    }

    // ✅ Step 3: Save the quote (ignore any organisationId from frontend)
    const quote = await Quotes.create({
      ...req.body,
      quoteId,
      createdBy: req.user.userId,
      organisationId,
    });

    // Log quote saved
    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "QUOTE_SAVED",
      details: `${productType} quote saved with ID ${quoteId}`,
      metadata: { quoteId, productType, client, organisationId: organisationId?.toString() },
      req
    });

    res.status(201).json({ message: "New Quote saved", quoteId, quote });
  } catch (e) {
    console.error("Save new quote error:", e);
    res.status(500).json({ message: "Failed to save new quote" });
  }
});

// List all new quotes
app.get("/api/new-quotes", authenticateToken, async (req, res) => {
  try {
    console.log("➡️ GET /api/new-quotes started");

    // Fetch authenticated user to determine organisation visibility
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const limit = Math.min(
      Math.max(parseInt(req.query.limit) || 50, 1),
      100
    );

    const skip = Math.max(
      parseInt(req.query.skip) || 0,
      0
    );

    // Build query based on role
    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? {}
      : { organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    // STEP 1: Fetch quotes only
    const queryStart = Date.now();

    let quotes = await Quotes.find(query)
      .select("-inputs -outputs -termsAndConditions -medicalUnderwritingNotes")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const queryTime = Date.now() - queryStart;

    // STEP 2: Populate users separately
    const populateStart = Date.now();

    quotes = await Quotes.populate(quotes, {
      path: "createdBy",
      select: "firstName lastName email"
    });

    const populateTime = Date.now() - populateStart;

    console.log(`📊 Quote query only: ${queryTime}ms`);
    console.log(`👤 Populate createdBy: ${populateTime}ms`);
    console.log(`📄 Quotes returned: ${quotes.length}`);
    console.log(`📍 Skip: ${skip} | Limit: ${limit}`);

    res.json(quotes);

  } catch (e) {
    console.error("List new quotes error:", e);
    res.status(500).json({
      message: "Failed to fetch new quotes"
    });
  }
});

// Get one new quote
app.get("/api/new-quotes/:id", authenticateToken, async (req, res) => {
  try {
    console.log(`➡️ GET /api/new-quotes/${req.params.id} started`);

    // Fetch authenticated user to determine organisation visibility
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();

    // Superuser: global access; others: org-scoped
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    // Measure MongoDB retrieval
    const dbStart = Date.now();

    const q = await Quotes.findOne(query);

    const dbTime = Date.now() - dbStart;

    if (!q) {
      return res.status(404).json({ message: "New Quote not found" });
    }

    // Measure JSON conversion and response size
    const jsonStart = Date.now();

    const json = JSON.stringify(q);

    const jsonTime = Date.now() - jsonStart;

    const sizeMB =
      Buffer.byteLength(json, "utf8") / 1024 / 1024;

    console.log(`✅ MongoDB quote query: ${dbTime}ms`);
    console.log(`📦 Quote size: ${sizeMB.toFixed(2)} MB`);
    console.log(`🔄 JSON conversion: ${jsonTime}ms`);

    res.type("application/json").send(json);

  } catch (e) {
    console.error("Get new quote error:", e);
    res.status(500).json({
      message: "Failed to fetch new quote"
    });
  }
});

// Update notes (e.g., medical underwriting) on a quote
app.patch("/api/new-quotes/:id/notes", authenticateToken, async (req, res) => {
  try {
    // Fetch authenticated user to determine organisation visibility
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const { medicalUnderwritingNotes } = req.body;
    const q = await Quotes.findOneAndUpdate(
      query,
      { $set: { medicalUnderwritingNotes: medicalUnderwritingNotes ?? "" } },
      { new: true }
    );
    if (!q) return res.status(404).json({ message: "Quote not found" });
    res.json({ message: "Notes updated", medicalUnderwritingNotes: q.medicalUnderwritingNotes });
  } catch (e) {
    console.error("Update quote notes error:", e);
    res.status(500).json({ message: "Failed to update notes" });
  }
});

/** Patch client details / terms on a quote (Exclusive Annuity only) */
app.patch("/api/new-quotes/:id/client", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId productType").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const quote = await Quotes.findOne(query).lean();
    if (!quote) return res.status(404).json({ message: "Quote not found" });

    // Only annuity quotes support client editing
    if (quote.productType !== "Exclusive Annuity" && quote.productType !== "annuity") {
      return res.status(403).json({ message: "Client editing is only supported for annuity quotes" });
    }

    const { client = {}, termsAndConditions } = req.body || {};
    const CLIENT_FIELDS = ["fullName", "dateOfBirth", "gender", "idNumber", "contactNumber", "email"];
    const REQUIRED_FIELDS = ["fullName", "dateOfBirth", "idNumber", "contactNumber", "email"];

    const $set = {};
    for (const field of CLIENT_FIELDS) {
      if (client[field] !== undefined) $set[`client.${field}`] = client[field];
    }

    if (termsAndConditions !== undefined) $set.termsAndConditions = termsAndConditions;

    // Validate required fields against the merged result (existing values + incoming)
    for (const field of REQUIRED_FIELDS) {
      const value = client[field] !== undefined ? client[field] : quote.client?.[field];
      if (!value) {
        return res.status(400).json({ message: `Missing required field: ${field}` });
      }
    }

    if (Object.keys($set).length === 0) {
      return res.status(400).json({ message: "No editable fields provided" });
    }

    const updated = await Quotes.findOneAndUpdate(query, { $set }, { new: true });

    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "QUOTE_UPDATED",
      details: `Annuity quote ${quote.quoteId || req.params.id} client details updated`,
      metadata: { quoteId: quote.quoteId, updatedFields: Object.keys($set) },
      req,
    });

    res.json({ message: "Quote updated", quote: updated });
  } catch (e) {
    console.error("Update quote client error:", e);
    res.status(500).json({ message: "Failed to update quote client" });
  }
});

// Delete new quote
app.delete("/api/new-quotes/:id", authenticateToken, async (req, res) => {
  try {
    // Fetch authenticated user to determine organisation visibility
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: req.params.id }
      : { _id: req.params.id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const q = await Quotes.findOneAndDelete(query);
    if (!q) return res.status(404).json({ message: "New Quote not found" });

    // Log quote deletion
    await logAudit({
      userId: req.user.userId,
      userEmail: req.user.email,
      userName: req.user.name,
      action: "QUOTE_DELETED",
      details: `Quote ${q.quoteId} deleted`,
      metadata: { quoteId: q.quoteId, productType: q.productType },
      req
    });

    res.json({ message: "Quote deleted successfully", id: req.params.id });
  } catch (e) {
    console.error("Delete new quote error:", e);
    res.status(500).json({ message: "Failed to delete new quote" });
  }
});

// Get users

app.get("/api/users", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const isSuperuser = requesterRole === "superuser";
    const isAdmin = requesterRole === "admin";

    if (!isSuperuser && !isAdmin) {
      return res.status(403).json({ message: "Forbidden: user management access denied" });
    }

    let query = {};

    if (!isSuperuser) {
      // Root Admin gate: their organisation must be the root organisation
      if (!authUser.organisationId) {
        return res.status(400).json({ message: "User is not assigned to an organisation" });
      }

      const requesterOrg = await Organisation.findById(authUser.organisationId).select("_id isRootOrganisation").lean();
      if (!requesterOrg) {
        return res.status(404).json({ message: "Organisation not found" });
      }
      if (!requesterOrg.isRootOrganisation) {
        return res.status(403).json({ message: "Forbidden: external organisation users cannot manage users" });
      }

      // Root Admin sees users across all organisations, but never platform superuser accounts
      query = { role: { $ne: "superuser" } };
    }

    const users = await User.find(query).select("-password");
    res.json(users);
  } catch (e) {
    console.error("Fetch users error:", e);
    res.status(500).json({ message: "Failed to fetch users" });
  }
});

/** Update user by id */
app.put("/api/users/:id", authenticateToken, async (req, res) => {
  try {
    const actor = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!actor) return res.status(401).json({ message: "Unauthorized" });

    const actorRole = String(actor.role || "").toLowerCase();
    const isSuperuser = actorRole === "superuser";
    const isAdmin = actorRole === "admin";

    if (!isSuperuser && !isAdmin) {
      return res.status(403).json({ message: "Forbidden: superuser or root organisation admin only" });
    }

    // Root Admin gate: their organisation must be the root organisation
    let actorOrg = null;
    if (!isSuperuser) {
      if (!actor.organisationId) {
        return res.status(400).json({ message: "User is not assigned to an organisation" });
      }

      actorOrg = await Organisation.findById(actor.organisationId).select("_id isRootOrganisation").lean();
      if (!actorOrg) {
        return res.status(404).json({ message: "Organisation not found" });
      }
      if (!actorOrg.isRootOrganisation) {
        return res.status(403).json({ message: "Forbidden: external organisation users cannot manage users" });
      }
    }

    // Superuser: any user by id. Root Admin: any non-superuser by id.
    const query = isSuperuser ? { _id: req.params.id } : { _id: req.params.id, role: { $ne: "superuser" } };

    const target = await User.findOne(query);
    if (!target) return res.status(404).json({ message: "User not found" });

    const targetRole = String(target.role || "").toLowerCase();

    // Nobody may modify a platform superuser account
    if (targetRole === "superuser") {
      return res.status(403).json({ message: "Forbidden: cannot update super admins" });
    }

    // Never allow promotion to superuser
    if (req.body?.role !== undefined) {
      const nextRole = String(req.body.role || "").toLowerCase();

      if (!["user", "admin"].includes(nextRole)) {
        return res.status(400).json({ message: "Invalid role: role must be user or admin" });
      }

      if (nextRole === "superuser") {
        return res.status(403).json({ message: "Forbidden: cannot assign super admin role" });
      }
    }

    // Resolve the organisation the user will belong to after this update
    let nextOrganisationId = target.organisationId || null;
    if (req.body?.organisationId !== undefined) {
      const requestedOrgId = req.body.organisationId;
      if (!requestedOrgId) {
        return res.status(400).json({ message: "organisationId cannot be null" });
      }
      const nextOrg = await Organisation.findById(requestedOrgId).select("_id isRootOrganisation").lean();
      if (!nextOrg) {
        return res.status(400).json({ message: "Invalid organisationId" });
      }
      nextOrganisationId = nextOrg._id;
    }

    // Determine the resulting organisation so role rules can be enforced
    const resultOrg = nextOrganisationId
      ? await Organisation.findById(nextOrganisationId).select("_id isRootOrganisation").lean()
      : null;

    // admin role is only valid inside the Root Organisation
    if (resultOrg && !resultOrg.isRootOrganisation) {
      const desiredRole = req.body?.role !== undefined
        ? String(req.body.role).toLowerCase()
        : targetRole;
      if (desiredRole === "admin") {
        return res.status(403).json({ message: "Forbidden: external organisations can only have Advisors (role: user)" });
      }
    }

    const allowedFields = ["firstName", "lastName", "email", "isActive", "role", "organisationId"];
    const updates = {};
    for (const key of allowedFields) {
      if (req.body?.[key] !== undefined) {
        updates[key] = req.body[key];
      }
    }

    if (updates.email !== undefined) updates.email = String(updates.email).toLowerCase().trim();

    if (updates.organisationId !== undefined) {
      updates.organisationId = nextOrganisationId;
    }

    if (updates.role !== undefined) updates.role = String(updates.role).toLowerCase();

    // Moving a user into an external organisation forces them back to Advisor
    if (resultOrg && !resultOrg.isRootOrganisation) {
      updates.role = "user";
    }

    const updated = await User.findByIdAndUpdate(req.params.id, updates, { new: true }).select("-password");

    await logAudit({
      userId: req.user.userId,
      userEmail: actor.email,
      userName: `${actor.firstName} ${actor.lastName}`,
      action: "USER_UPDATED",
      details: `User ${updated?.email} updated by ${actor.email}`,
      metadata: { targetUserId: target._id, targetUserEmail: target.email, updates },
      req
    });

    res.json({ message: "Member updated successfully", user: updated });
  } catch (e) {
    console.error("Update user error:", e);
    res.status(500).json({ message: "Failed to update member" });
  }
});

/** Delete user by id (superuser only) */
app.delete("/api/users/:id", authenticateToken, async (req, res) => {
  try {
    const actor = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!actor) return res.status(401).json({ message: "Unauthorized" });

    const actorRole = String(actor.role || "").toLowerCase();
    if (actorRole !== "superuser") {
      return res.status(403).json({ message: "Forbidden: superuser only" });
    }

    const query = { _id: req.params.id };

    const user = await User.findOneAndDelete(query).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });

    await logAudit({
      userId: req.user.userId,
      userEmail: actor.email,
      userName: `${actor.firstName} ${actor.lastName}`,
      action: "USER_DELETED",
      details: `User ${user.email} deleted`,
      metadata: { deletedUserId: user._id, deletedUserEmail: user.email },
      req
    });

    res.json({ message: "Member deleted successfully", id: req.params.id });
  } catch (e) {
    console.error("Delete user error:", e);
    res.status(500).json({ message: "Failed to delete member" });
  }
});


// Utility function to fetch quote by ID
async function getQuoteById(id, isLegacy = false) {
  if (isLegacy) {
    return await Quote.findById(id).lean();
  } else {
    return await Quotes.findById(id).lean();
  }
}

// Download PDF (this is for social light do not delete it)
async function renderQuoteHTML(quote) {
  // Basic HTML render — improve this later using your React structure
  const logo = "https://sociallightbw.s3.af-south-1.amazonaws.com/socialDark.png";
  return `
    <!DOCTYPE html>
    <html>
      <head>
        <title>Quote PDF</title>
        <link href="https://fonts.googleapis.com/css2?family=Raleway&display=swap" rel="stylesheet">
        <style>
          body {
            font-family: 'Raleway', sans-serif;
            font-size: 14px;
            padding: 20px;
            background: white;
          }
          .logo {
            height: 50px;
            margin-bottom: 20px;
          }
          table {
            width: 100%;
            border-collapse: collapse;
          }
          th, td {
            padding: 6px;
            border: 1px solid #ddd;
          }
          h2 {
            margin-top: 30px;
            font-size: 18px;
          }
        </style>
      </head>
      <body>
        <img src="${logo}" class="logo" alt="Logo" />
        <h2>Quote #${quote.quoteId}</h2>
        <p>Date: ${new Date(quote.createdAt).toLocaleDateString()}</p>
        <p><strong>Client:</strong> ${quote.client?.fullName || quote.client?.companyName}</p>
        <p><strong>Product:</strong> ${quote.productType || "Annuity"}</p>

        <h2>Inputs</h2>
        <pre>${JSON.stringify(quote.inputs || {}, null, 2)}</pre>

        <h2>Outputs</h2>
        <pre>${JSON.stringify(quote.outputs || {}, null, 2)}</pre>
      </body>
    </html>
  `;
}

app.get("/api/quotes/:id/generate-pdf", authenticateToken, async (req, res) => {
  const { id } = req.params;
  const isLegacy = req.query.legacy === "true";

  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();
    const query = requesterRole === "superuser"
      ? { _id: id }
      : { _id: id, organisationId: authUser.organisationId };

    if (!query.organisationId && requesterRole !== "superuser") {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const isLegacyQuote = isLegacy ? Quote : Quotes;
    const quote = await isLegacyQuote.findOne(query).lean();
    if (!quote) {
      return res.status(404).json({ error: "Quote not found" });
    }

    const html = await renderQuoteHTML(quote);

    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    page.on("console", msg => console.log("Page console:", msg.text()));

    await page.setContent(html, { waitUntil: "networkidle0" });
    await new Promise(r => setTimeout(r, 500)); // tiny settle

    const pdfBuffer = await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "20mm", bottom: "20mm", left: "10mm", right: "10mm" },
    });

    await browser.close();

    // 🧪 Server-side sanity log
    console.log("PDF bytes:", pdfBuffer.length, "head:", pdfBuffer.slice(0, 5).toString());

    // Preview inline while testing
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename=quote-${id}.pdf`,
      "Content-Length": pdfBuffer.length,
    });
    return res.end(pdfBuffer);
  } catch (err) {
    console.error("PDF generation error:", err);
    return res.status(500).json({ error: "Failed to generate PDF", detail: String(err?.message || err) });
  }
});

// Rough page count from a PDF buffer (works for Chrome's uncompressed page tree).
function countPdfPages(buffer) {
  const text = buffer.toString("latin1");
  const matches = text.match(/\/Type\s*\/Page[^s]/g);
  return matches ? matches.length : 0;
}

app.post("/api/quotes/html-to-pdf", authenticateToken, async (req, res) => {
  let browser;
  try {
    const { html, targetPages } = req.body;
    if (!html) return res.status(400).json({ error: "Missing HTML content" });

    const target = Number(targetPages) > 0 ? Number(targetPages) : 0;

    const browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    // A4 (210mm) with 12mm margins on every side => 186mm of printable width
    // (703px @ 96dpi). The page is laid out at exactly that width so no element
    // is ever wider than the printable area and nothing gets clipped.
    const PRINT_WIDTH_PX = Math.round(((210 - 24) / 25.4) * 96);
    const PRINT_HEIGHT_PX = Math.round(((297 - 24) / 25.4) * 96);

    await page.setViewport({ width: PRINT_WIDTH_PX, height: PRINT_HEIGHT_PX });
    await page.emulateMediaType("print");
    await page.setContent(html, { waitUntil: "networkidle0" });
    await new Promise(r => setTimeout(r, 800)); // small delay for fonts/images

    const pdfOptions = {
      format: "A4",
      printBackground: true,
      margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" },
    };

    let pdfBuffer;

    if (target > 0) {
      // 1) Analytic first guess: shrink so the measured content height fits the target pages.
      const contentHeight = await page.evaluate(
        () => document.documentElement.scrollHeight
      );
      const available = PRINT_HEIGHT_PX * target * 0.97; // safety margin for un-splittable blocks
      let scale = contentHeight > available ? available / contentHeight : 1;
      scale = Math.min(1, Math.max(0.6, scale));

      pdfBuffer = await page.pdf({ ...pdfOptions, scale });

      // 2) Verify and step down if the un-splittable tables still push a third page.
      for (let i = 0; i < 5; i++) {
        const pages = countPdfPages(pdfBuffer);
        if (!pages || pages <= target || scale <= 0.6) break;
        scale = Math.max(0.6, scale - 0.05);
        pdfBuffer = await page.pdf({ ...pdfOptions, scale });
      }

      const finalPages = countPdfPages(pdfBuffer);
      if (finalPages > target) {
        console.warn(
          `⚠️ html-to-pdf: could not fit into ${target} pages (got ${finalPages} at scale ${scale.toFixed(2)})`
        );
      }
    } else {
      pdfBuffer = await page.pdf(pdfOptions);
    }

    await browser.close();

    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=quote.pdf`,
      "Content-Length": pdfBuffer.length,
    });
    res.end(pdfBuffer);
  } catch (err) {
    console.error("❌ html-to-pdf failed:", err);
    if (browser) await browser.close().catch(() => {});
    res.status(500).json({ error: "Failed to generate PDF" });
  }
});



/* ----------------------------- Audit Log API Endpoints -------------------------- */

// Get all audit logs (with optional filtering)
app.get("/api/audit-logs", authenticateToken, async (req, res) => {
  try {
    const { action, userId, startDate, endDate, limit = 100, skip = 0 } = req.query;

    const query = {};

    // Filter by action type
    if (action) {
      query.action = action;
    }

    // Filter by userId
    if (userId) {
      query.userId = userId;
    }

    // Filter by date range
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        query.createdAt.$gte = new Date(startDate);
      }
      if (endDate) {
        query.createdAt.$lte = new Date(endDate);
      }
    }

    const logs = await AuditLog.find(query)
      .sort({ createdAt: -1 })
      .populate("userId", "firstName lastName email")
      .limit(parseInt(limit))
      .skip(parseInt(skip));

    const total = await AuditLog.countDocuments(query);

    res.json({ logs, total, limit: parseInt(limit), skip: parseInt(skip) });
  } catch (e) {
    console.error("Audit logs fetch error:", e);
    res.status(500).json({ message: "Failed to fetch audit logs" });
  }
});

// Get audit logs summary (counts by action)
app.get("/api/audit-logs/summary", authenticateToken, async (req, res) => {
  try {
    const summary = await AuditLog.aggregate([
      {
        $group: {
          _id: "$action",
          count: { $sum: 1 }
        }
      },
      {
        $sort: { count: -1 }
      }
    ]);

    const recentLogs = await AuditLog.find()
      .sort({ createdAt: -1 })
      .limit(10)
      .populate("userId", "firstName lastName email");

    res.json({ summary, recentLogs });
  } catch (e) {
    console.error("Audit logs summary error:", e);
    res.status(500).json({ message: "Failed to fetch audit logs summary" });
  }
});

/* ----------------------------- Start server -------------------------- */
// Server is started via httpServer.listen above for Socket.io support

/* --------------------------- Policy conversions ---------------------- */
/**
 * Conversions (policy drafts) are shared across users so that Admins /
 * Super Admins can review what Advisors submit. Documents are stored as
 * loose sub-documents; the schema is intentionally permissive.
 */
const conversionSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    status: { type: String, default: "draft", index: true },
    initiatedBy: { type: String, default: null, index: true },
    assignedTo: { type: String, default: null, index: true },
  },
  { strict: false, timestamps: true }
);
const Conversion =
  mongoose.models.Conversion || mongoose.model("Conversion", conversionSchema, "conversions");

const isReviewer = (role) => {
  const r = String(role || "").toLowerCase();
  return r === "admin" || r === "superuser" || r === "super_admin" || r === "superadmin";
};

/**
 * The JWT carries the role that was current at sign-in. If it does not look
 * like a reviewer we re-read the user, so a promoted Admin is not locked out
 * of the review queue until they sign in again.
 */
const resolveReviewer = async (req) => {
  if (isReviewer(req.user?.role)) return true;
  try {
    const user = await User.findById(req.user.userId).select("role").lean();
    return isReviewer(user?.role);
  } catch {
    return false;
  }
};

const resolveUserRole = async (req) => {
  try {
    const user = await User.findById(req.user.userId).select("role").lean();
    return String(user?.role || req.user?.role || "").toLowerCase();
  } catch {
    return String(req.user?.role || "").toLowerCase();
  }
};

// List conversions visible to the caller.
// Reviewers see every conversion that left "draft"; advisors see their own.
app.get("/api/conversions", authenticateToken, async (req, res) => {
  try {
    const uid = String(req.user.userId);
    // Approved conversions are client records: everyone can see those so the
    // Clients directory is the same for all users.
    const approvedStatuses = ["approved", "APPROVED", "active", "ACTIVE"];
    const draftStatuses = ["draft", "DRAFT"];
    const reviewer = await resolveReviewer(req);
    const query = reviewer
      ? {
          $or: [
            { status: { $nin: draftStatuses } },
            { initiatedBy: uid },
            { assignedTo: uid },
          ],
        }
      : { $or: [{ initiatedBy: uid }, { assignedTo: uid }, { status: { $in: approvedStatuses } }] };
    const items = await Conversion.find(query).sort({ updatedAt: -1 }).lean();
    res.json(items.map(({ _id, __v, ...rest }) => rest));
  } catch (e) {
    console.error("List conversions error:", e);
    res.status(500).json({ message: "Failed to fetch conversions" });
  }
});

/* --------------------------- Notifications --------------------------- */
/**
 * Notifications used to live only in the recipient's browser, delivered over
 * the socket — so a reviewer who was offline (or on another machine) never
 * learned about an assignment. They are shared records now, read back from
 * the API, which keeps the bell and the Conversions list in agreement.
 */
const notificationSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    draftId: { type: String, index: true },
    kind: { type: String, default: "assignment" },
    status: { type: String, default: "pending", index: true },
    recipientId: { type: String, default: null, index: true },
    recipientName: { type: String, default: null },
    advisorName: { type: String, default: null },
    clientName: { type: String, default: null },
    policyType: { type: String, default: null },
    reason: { type: String, default: null },
    read: { type: Boolean, default: false },
    createdAt: { type: String, default: () => new Date().toISOString() },
  },
  { strict: false }
);
const Notification =
  mongoose.models.AppNotification ||
  mongoose.model("AppNotification", notificationSchema, "notifications");

const cleanNotification = ({ _id, __v, ...rest }) => rest;

// Super Admins see everything; everyone else sees what is addressed to them.
app.get("/api/notifications", authenticateToken, async (req, res) => {
  try {
    const uid = String(req.user.userId);
    const role = await resolveUserRole(req);
    const isSuper = role === "superuser" || role === "super_admin" || role === "superadmin";
    const query = isSuper ? {} : { recipientId: uid };
    const items = await Notification.find(query).sort({ createdAt: -1 }).limit(200).lean();
    res.json(items.map(cleanNotification));
  } catch (e) {
    console.error("List notifications error:", e);
    res.status(500).json({ message: "Failed to fetch notifications" });
  }
});

app.post("/api/notifications", authenticateToken, async (req, res) => {
  try {
    const now = new Date().toISOString();
    const payload = {
      ...req.body,
      id: req.body?.id || `nt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      recipientId: req.body?.recipientId ? String(req.body.recipientId) : null,
      read: false,
      createdAt: now,
    };
    delete payload._id;
    const saved = await Notification.findOneAndUpdate(
      { id: payload.id },
      { $set: payload },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();
    res.json(cleanNotification(saved));
  } catch (e) {
    console.error("Create notification error:", e);
    res.status(500).json({ message: "Failed to create notification" });
  }
});

app.patch("/api/notifications/read", authenticateToken, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const query = ids ? { id: { $in: ids } } : { recipientId: String(req.user.userId) };
    await Notification.updateMany(query, { $set: { read: true } });
    res.json({ message: "Notifications marked read" });
  } catch (e) {
    console.error("Mark notifications read error:", e);
    res.status(500).json({ message: "Failed to update notifications" });
  }
});

// Resolve (or supersede) every pending notification attached to a conversion.
app.patch("/api/notifications/draft/:draftId", authenticateToken, async (req, res) => {
  try {
    const status = req.body?.status || "superseded";
    await Notification.updateMany(
      { draftId: req.params.draftId, status: "pending" },
      {
        $set: {
          status,
          reason: req.body?.reason ?? null,
          ...(status === "superseded" ? {} : { read: false }),
        },
      }
    );
    res.json({ message: "Notifications updated" });
  } catch (e) {
    console.error("Resolve notifications error:", e);
    res.status(500).json({ message: "Failed to update notifications" });
  }
});



// Upsert a conversion (create draft, autosave, submit, approve, reject...)
app.put("/api/conversions/:id", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const payload = { ...req.body, id: req.params.id };
    delete payload._id;
    const saved = await Conversion.findOneAndUpdate(
      { id: req.params.id },
      { $set: payload },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();
    const { _id, __v, ...rest } = saved;
    res.json(rest);
  } catch (e) {
    console.error("Save conversion error:", e);
    res.status(500).json({ message: "Failed to save conversion" });
  }
});

// Atomically submit an existing conversion after its latest draft save has
// completed. The client waits for this response before notifying the reviewer.
app.patch("/api/conversions/:id/submit", authenticateToken, async (req, res) => {
  try {
    const id = req.params.id;
    const uid = String(req.user.userId);
    const conversion = await Conversion.findOne({ id });
    if (!conversion) return res.status(404).json({ message: "Conversion not found" });
    if (String(conversion.initiatedBy || "") !== uid) {
      return res.status(403).json({ message: "Only the initiating advisor can submit this conversion" });
    }

    const now = new Date().toISOString();
    conversion.set({
      status: "pending_approval",
      assignedTo: req.body?.assignedTo || null,
      assignedToName: req.body?.assignedToName || null,
      assignedAt: req.body?.assignedAt || now,
      submittedAt: req.body?.submittedAt || now,
      attempt: Number(req.body?.attempt || conversion.attempt || 1),
      rejectedBy: null,
      rejectedByName: null,
      rejectedAt: null,
      rejectionReason: null,
      reviewNote: null,
      reviewedBy: null,
      reviewedByName: null,
      reviewedAt: null,
      updatedAt: now,
    });
    const saved = await conversion.save();
    const { _id, __v, ...rest } = saved.toObject();
    res.json(rest);
  } catch (e) {
    console.error("Submit conversion error:", e);
    res.status(500).json({ message: "Failed to submit conversion" });
  }
});

app.delete("/api/conversions/:id", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    await Conversion.deleteOne({ id: req.params.id });
    res.json({ message: "Conversion deleted", id: req.params.id });
  } catch (e) {
    console.error("Delete conversion error:", e);
    res.status(500).json({ message: "Failed to delete conversion" });
  }
});

/* --------------------------- Policy workflow ---------------------- */
const policyStatusEnum = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "ACTIVE", "RETURNED"];

const policySchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: policyStatusEnum, default: "DRAFT", index: true },
    clientId: { type: String, index: true },
    createdBy: { type: String, index: true },
    initiatedBy: { type: String, default: null, index: true },
    initiatedByName: { type: String, default: null },
    initiatedAt: { type: Date, default: null },
    assignedTo: { type: String, default: null, index: true },
    assignedToName: { type: String, default: null },
    assignedAt: { type: Date, default: null },
    approvedBy: { type: String, default: null },
    approvedByName: { type: String, default: null },
    submittedAt: { type: Date, default: null },
    approvedAt: { type: Date, default: null },
    activatedAt: { type: Date, default: null },
    productType: { type: String },
    quoteId: { type: String, index: true },
    premium: { type: Number },
    form: { type: mongoose.Schema.Types.Mixed, default: {} },
    step: { type: Number, default: 0 },
    optionLabel: { type: String },
    returnReason: { type: String, default: null },
    reviewNote: { type: String, default: null },
  },
  { strict: false, timestamps: true }
);
const Policy =
  mongoose.models.Policy || mongoose.model("Policy", policySchema, "policies");

const policyActor = (req) => ({
  id: String(req.user?.userId || ""),
  name: req.user?.userName || req.user?.name || req.user?.email || null,
});

const resolvedPolicyActor = async (req) => {
  const actor = policyActor(req);
  if (actor.name) return actor;
  const user = await User.findById(actor.id).select("firstName lastName email").lean();
  return {
    id: actor.id,
    name: user ? `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email : null,
  };
};

const cleanPolicy = ({ _id, __v, ...rest }) => ({
  ...rest,
  initiatedBy: rest.initiatedBy || rest.createdBy || null,
});

const policyError = (res, e, fallback = "Policy operation failed") =>
  res.status(500).json({ message: fallback, detail: e?.message });

// POST /api/policies — Create policy in DRAFT status from quote
// GET /api/policies/approvers — read-only list of eligible reviewers for policy conversion.
// Registered before dynamic /api/policies/:id routes.
app.get("/api/policies/approvers", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) return res.status(401).json({ message: "User not found" });
    const requesterRole = String(authUser.role || "").toLowerCase();
    // Authorised policy conversion users: any authenticated user with conversion access.
    // Eligible reviewers: active Admins and Super Admins.
    const query = { role: { $in: ["admin", "superuser"] }, isActive: { $ne: false } };
    const users = await User.find(query).select("_id firstName lastName email role organisationId").lean();
    // Organisation filtering: external-org users only see root-org admins/superadmins.
    let filtered = users;
    if (requesterRole !== "superuser" && requesterRole !== "admin") {
      // Advisors/external users: only root organisation admins
      const rootOrgs = await Organisation.find({ isRootOrganisation: true }).select("_id").lean();
      const rootIds = new Set(rootOrgs.map((o) => String(o._id)));
      filtered = users.filter((u) => !u.organisationId || rootIds.has(String(u.organisationId)));
    }
    const result = filtered.map((u) => ({
      id: String(u._id),
      name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email,
      role: u.role,
    }));
    res.json(result);
  } catch (e) {
    console.error("Fetch approvers error:", e);
    res.status(500).json({ message: "Failed to fetch approvers" });
  }
});

// GET /api/policies/by-quote/:quoteId — find existing policy conversion for a quotation (resume draft).
app.get("/api/policies/by-quote/:quoteId", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;
    const policies = await Policy.find({ quoteId: req.params.quoteId }).lean();
    if (policies.length === 0) return res.status(404).json({ message: "No policy for this quotation" });
    if (policies.length > 1) return res.status(409).json({ message: "Multiple policy conversions exist for this quotation" });
    res.json(cleanPolicy(policies[0]));
  } catch (e) {
    policyError(res, e, "Failed to fetch policy");
  }
});

app.post("/api/policies", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const { quoteId, productType, form, step, optionLabel, premium, clientId, annuitySelection } = req.body || {};
    const actor = await resolvedPolicyActor(req);
    // One quotation -> one policy conversion. Resume existing draft if present.
    if (quoteId) {
      const existing = await Policy.find({ quoteId }).lean();
      if (existing.length > 1) return res.status(409).json({ message: "Multiple policy conversions exist for this quotation" });
      if (existing.length === 1) return res.status(200).json(cleanPolicy(existing[0]));
    }
    const now = new Date();
    const id = `POL-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
    let policy;
    try {
      policy = await Policy.create({
        id,
        status: "DRAFT",
        createdBy: actor.id,
        initiatedBy: actor.id,
        initiatedByName: actor.name,
        initiatedAt: now,
        quoteId: quoteId || null,
        productType: productType || null,
        form: form || {},
        step: step || 0,
        optionLabel: optionLabel || null,
        premium: premium || null,
        clientId: clientId || null,
        annuitySelection: annuitySelection || null,
      });
    } catch (e) {
      if (e?.code === 11000 && quoteId) {
        const dup = await Policy.findOne({ quoteId }).lean();
        if (dup) return res.status(200).json(cleanPolicy(dup));
      }
      throw e;
    }
    res.status(201).json(cleanPolicy(policy.toObject()));
  } catch (e) {
    console.error("Create policy error:", e);
    policyError(res, e, "Failed to create policy");
  }
});

// GET /api/policy-records/:id — Load one shared conversion for its owner/reviewer.
// This intentionally uses a distinct prefix so it cannot shadow /api/policies/pipeline.
app.get("/api/policy-records/:id", authenticateToken, async (req, res) => {
  try {
    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    const uid = String(req.user.userId);
    const reviewer = await resolveReviewer(req);
    const role = await resolveUserRole(req);
    const superAdmin = role === "superuser" || role === "super_admin" || role === "superadmin";
    const owner = String(policy.initiatedBy || policy.createdBy || "") === uid;
    const assignee = String(policy.assignedTo || "") === uid;
    if (!owner && !assignee && !superAdmin && !(reviewer && ["APPROVED", "ACTIVE"].includes(policy.status))) {
      return res.status(403).json({ message: "You do not have access to this conversion" });
    }
    res.json(cleanPolicy(policy));
  } catch (e) {
    console.error("Get policy error:", e);
    policyError(res, e, "Failed to fetch policy");
  }
});

// PATCH /api/policies/:id — Edit policy (only if DRAFT/RETURNED and user is creator)
app.patch("/api/policies/:id", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    if (policy.status !== "DRAFT" && policy.status !== "RETURNED") return res.status(400).json({ message: "Only DRAFT or RETURNED policies can be edited" });
    const actor = policyActor(req);
    if (policy.createdBy && String(policy.createdBy) !== String(actor.id)) {
      return res.status(403).json({ message: "Only the creator can edit this policy" });
    }
    const allowed = ["form", "step", "optionLabel", "premium", "productType", "clientId", "annuitySelection"];
    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }
    const updated = await Policy.findOneAndUpdate({ id: req.params.id }, { $set: update }, { new: true }).lean();
    const { _id, __v, ...rest } = updated;
    res.json(rest);
  } catch (e) {
    console.error("Update policy error:", e);
    policyError(res, e, "Failed to update policy");
  }
});

// PATCH /api/policies/:id/submit — Change status DRAFT/RETURNED → PENDING_APPROVAL
app.patch("/api/policies/:id/submit", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    if (policy.status !== "DRAFT" && policy.status !== "RETURNED") return res.status(400).json({ message: "Only DRAFT or RETURNED policies can be submitted" });
    const actor = await resolvedPolicyActor(req);
    if ((policy.initiatedBy || policy.createdBy) && String(policy.initiatedBy || policy.createdBy) !== String(actor.id)) {
      return res.status(403).json({ message: "Only the creator can submit this policy" });
    }
    if (!req.body?.assignedTo) return res.status(400).json({ message: "A reviewer is required" });
    const update = {
      status: "PENDING_APPROVAL",
      submittedAt: new Date(),
      initiatedBy: policy.initiatedBy || policy.createdBy || actor.id,
      initiatedByName: policy.initiatedByName || actor.name,
      initiatedAt: policy.initiatedAt || policy.createdAt || new Date(),
      returnReason: null,
      reviewNote: null,
    };
    if (req.body?.assignedTo) update.assignedTo = String(req.body.assignedTo);
    if (req.body?.assignedToName) update.assignedToName = String(req.body.assignedToName);
    if (req.body?.assignedTo) update.assignedAt = new Date();
    const updated = await Policy.findOneAndUpdate(
      { id: req.params.id },
      { $set: update },
      { new: true }
    ).lean();
    const notificationId = `assignment_${updated.id}_${Date.now()}`;
    await Notification.findOneAndUpdate(
      { id: notificationId },
      {
        $set: {
          id: notificationId,
          draftId: updated.id,
          kind: "assignment",
          status: "pending",
          recipientId: updated.assignedTo,
          recipientName: updated.assignedToName,
          advisorName: updated.initiatedByName || actor.name,
          clientName: updated.form?.fullName || updated.form?.clientName || null,
          policyType: updated.form?.productName || updated.optionLabel || updated.productType || null,
          read: false,
          createdAt: new Date().toISOString(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ...cleanPolicy(updated), notificationId });
  } catch (e) {
    console.error("Submit policy error:", e);
    policyError(res, e, "Failed to submit policy");
  }
});

// PATCH /api/policies/:id/reassign — Move a pending conversion to another reviewer.
app.patch("/api/policies/:id/reassign", authenticateToken, async (req, res) => {
  try {
    if (!(await resolveReviewer(req))) return res.status(403).json({ message: "Only reviewers can reassign conversions" });
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    if (policy.status !== "PENDING_APPROVAL") return res.status(400).json({ message: "Only pending conversions can be reassigned" });
    const actor = await resolvedPolicyActor(req);
    const role = String((await User.findById(actor.id).select("role").lean())?.role || req.user.role || "").toLowerCase();
    const isSuper = role === "superuser" || role === "super_admin" || role === "superadmin";
    if (!isSuper && String(policy.assignedTo || "") !== actor.id) {
      return res.status(403).json({ message: "This conversion is assigned to another reviewer" });
    }
    const assignedTo = req.body?.assignedTo ? String(req.body.assignedTo) : null;
    if (!assignedTo) return res.status(400).json({ message: "A reviewer is required" });
    const now = new Date();
    const entry = {
      at: now.toISOString(),
      byId: actor.id,
      byName: actor.name,
      fromId: policy.assignedTo || null,
      fromName: policy.assignedToName || null,
      toId: assignedTo,
      toName: req.body?.assignedToName || null,
    };
    const updated = await Policy.findOneAndUpdate(
      { id: req.params.id },
      { $set: { assignedTo, assignedToName: entry.toName, assignedAt: now }, $push: { reassignments: entry } },
      { new: true }
    ).lean();
    await Notification.updateMany({ draftId: req.params.id, status: "pending" }, { $set: { status: "superseded" } });
    res.json(cleanPolicy(updated));
  } catch (e) {
    console.error("Reassign policy error:", e);
    policyError(res, e, "Failed to reassign policy");
  }
});

// PATCH /api/policies/:id/approve — Change status PENDING_APPROVAL → APPROVED (admin/super admin only)
app.patch("/api/policies/:id/approve", authenticateToken, async (req, res) => {
  try {
    if (!(await resolveReviewer(req))) return res.status(403).json({ message: "Only admins can approve policies" });
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    if (policy.status !== "PENDING_APPROVAL") return res.status(400).json({ message: "Only PENDING_APPROVAL policies can be approved" });
    const actor = await resolvedPolicyActor(req);
    const role = String((await User.findById(actor.id).select("role").lean())?.role || req.user.role || "").toLowerCase();
    const isSuper = role === "superuser" || role === "super_admin" || role === "superadmin";
    if (!isSuper && String(policy.assignedTo || "") !== actor.id) {
      return res.status(403).json({ message: "This conversion is assigned to another reviewer" });
    }
    if (!isSuper && String(policy.initiatedBy || policy.createdBy || "") === actor.id) {
      return res.status(403).json({ message: "Admins cannot approve their own conversions" });
    }
    const fullName = String(policy.form?.fullName || "").trim();
    const idNumber = String(policy.form?.idNumber || "").trim();
    if (!fullName || !idNumber) {
      return res.status(400).json({ message: "Client name and ID number are required before approval" });
    }
    const normalizedIdNumber = String(idNumber).trim();
    let client = await Client.findOne({ idNumber: normalizedIdNumber });
    if (!client) {
      const clientNumber = `ELC-${new Date().getFullYear()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      client = await Client.create({
        clientNumber,
        fullName,
        idNumber: normalizedIdNumber,
        email: policy.form?.email || null,
        contactNumber: policy.form?.contactNumber || null,
        dateOfBirth: policy.form?.dateOfBirth || null,
        status: "ACTIVE",
        createdFromPolicy: policy.id,
        createdFromQuote: policy.quoteId || null,
      });
    }
    const updated = await Policy.findOneAndUpdate(
      { id: req.params.id },
      { $set: { status: "APPROVED", approvedBy: actor.id, approvedByName: actor.name, approvedAt: new Date(), reviewedBy: actor.id, reviewedByName: actor.name, reviewedAt: new Date(), reviewNote: req.body?.note || null, clientId: client._id.toString() } },
      { new: true }
    ).lean();
    await Notification.updateMany({ draftId: req.params.id, status: "pending" }, { $set: { status: "approved", read: false, reason: req.body?.note || null } });
    res.json(cleanPolicy(updated));
  } catch (e) {
    console.error("Approve policy error:", e);
    policyError(res, e, "Failed to approve policy");
  }
});

// PATCH /api/policies/:id/return — Change status PENDING_APPROVAL → RETURNED with reason
app.patch("/api/policies/:id/return", authenticateToken, async (req, res) => {
  try {
    if (!(await resolveReviewer(req))) return res.status(403).json({ message: "Only admins can return policies" });
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const policy = await Policy.findOne({ id: req.params.id }).lean();
    if (!policy) return res.status(404).json({ message: "Policy not found" });
    if (policy.status !== "PENDING_APPROVAL") return res.status(400).json({ message: "Only PENDING_APPROVAL policies can be returned" });
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ message: "Return reason is required" });
    const actor = await resolvedPolicyActor(req);
    const role = String((await User.findById(actor.id).select("role").lean())?.role || req.user.role || "").toLowerCase();
    const isSuper = role === "superuser" || role === "super_admin" || role === "superadmin";
    if (!isSuper && String(policy.assignedTo || "") !== actor.id) {
      return res.status(403).json({ message: "This conversion is assigned to another reviewer" });
    }
    const updated = await Policy.findOneAndUpdate(
      { id: req.params.id },
      { $set: { status: "RETURNED", returnReason: reason, rejectionReason: reason, rejectedBy: actor.id, rejectedByName: actor.name, rejectedAt: new Date(), reviewedBy: actor.id, reviewedByName: actor.name, reviewedAt: new Date(), reviewNote: reason } },
      { new: true }
    ).lean();
    await Notification.updateMany({ draftId: req.params.id, status: "pending" }, { $set: { status: "rejected", read: false, reason } });
    res.json(cleanPolicy(updated));
  } catch (e) {
    console.error("Return policy error:", e);
    policyError(res, e, "Failed to return policy");
  }
});

// GET /api/policies/pipeline — Shared conversion workspace, scoped by role.
app.get("/api/policies/pipeline", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const uid = String(req.user.userId);
    const role = await resolveUserRole(req);
    const isSuper = role === "superuser" || role === "super_admin" || role === "superadmin";
    const statuses = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "ACTIVE"];
    const ownership = [{ initiatedBy: uid }, { createdBy: uid }];
    const query = isSuper
      ? { status: { $in: statuses } }
      : role === "admin"
        ? { status: { $in: statuses }, $or: [...ownership, { assignedTo: uid }, { status: { $in: ["APPROVED", "ACTIVE"] } }] }
        : { status: { $in: statuses }, $or: [...ownership, { status: { $in: ["APPROVED", "ACTIVE"] } }] };
    const items = await Policy.find(query).sort({ updatedAt: -1 }).lean();
    res.json(items.map(cleanPolicy));
  } catch (e) {
    console.error("Pipeline policies error:", e);
    res.status(500).json({ message: "Failed to fetch pipeline policies" });
  }
});

// GET /api/dashboard/stats — Lightweight dashboard counts
app.get("/api/dashboard/stats", authenticateToken, async (req, res) => {
  try {
    const authUser = await User.findById(req.user.userId).select("role organisationId").lean();
    if (!authUser) {
      return res.status(401).json({ message: "User not found" });
    }

    const requesterRole = String(authUser.role || "").toLowerCase();

    // For non-superusers, require organisationId
    if (requesterRole !== "superuser" && !authUser.organisationId) {
      return res.status(400).json({ message: "User is not assigned to an organisation" });
    }

    const orgFilter = requesterRole === "superuser" ? {} : { organisationId: authUser.organisationId };

    // Only Quotes has organisationId - can safely filter
    // Client, Policy, Conversion do NOT have organisationId - cannot safely scope
    const [totalQuotations] = await Promise.all([
      Quotes.countDocuments(orgFilter),
    ]);

    let convertedQuotations = 0;
    let activeClients = 0;
    let activePolicies = 0;

    if (requesterRole === "superuser") {
      // Superuser sees global stats for all models
      [convertedQuotations, activeClients, activePolicies] = await Promise.all([
        Policy.distinct("quoteId", { status: { $in: ["APPROVED", "ACTIVE"] }, quoteId: { $nin: [null, ""] } }),
        Client.countDocuments({ status: "ACTIVE" }),
        Policy.countDocuments({ status: { $in: ["APPROVED", "ACTIVE"] } }),
      ]);
      convertedQuotations = convertedQuotations.length;
    } else {
      // For organisation users: these models lack organisationId
      // Return 0 to avoid cross-organisation data leakage
      convertedQuotations = 0;
      activeClients = 0;
      activePolicies = 0;
    }

    res.json({
      totalQuotations,
      convertedQuotations,
      activeClients,
      activePolicies,
      _meta: {
        organisationScoped: requesterRole !== "superuser",
        note: requesterRole !== "superuser"
          ? "convertedQuotations, activeClients, activePolicies require organisationId on Client/Policy models for safe scoping"
          : null,
      },
    });
  } catch (e) {
    console.error("Dashboard stats error:", e);
    res.status(500).json({ message: "Failed to fetch dashboard stats" });
  }
});

// GET /api/clients/:id/policies — Fetch approved/active policies for a client
app.get("/api/clients/:id/policies", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const clientId = req.params.id;
    const items = await Policy.find({ clientId, status: { $in: ["APPROVED", "ACTIVE"] } }).sort({ approvedAt: -1 }).lean();
    res.json(items.map(({ _id, __v, ...rest }) => rest));
  } catch (e) {
    console.error("Client policies error:", e);
    res.status(500).json({ message: "Failed to fetch client policies" });
  }
});

// GET /api/clients — Fetch all clients
app.get("/api/clients", authenticateToken, async (_req, res) => {
  try {
    const access = await requireRootOrgAccess(_req, res);
    if (!access) return;

    const clients = await Client.find().sort({ createdAt: -1 }).lean();
    res.json(clients);
  } catch (e) {
    console.error("Fetch clients error:", e);
    res.status(500).json({ message: "Failed to fetch clients" });
  }
});

// GET /api/clients/:id — Fetch a single client
app.get("/api/clients/:id", authenticateToken, async (req, res) => {
  try {
    const access = await requireRootOrgAccess(req, res);
    if (!access) return;

    const client = await Client.findById(req.params.id).lean();
    if (!client) return res.status(404).json({ message: "Client not found" });
    res.json(client);
  } catch (e) {
    console.error("Fetch client error:", e);
    res.status(500).json({ message: "Failed to fetch client" });
  }
});