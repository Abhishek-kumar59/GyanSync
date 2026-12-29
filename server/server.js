const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const multer = require('multer');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const crypto = require('crypto');
const { sendPasswordResetEmail, sendWelcomeEmail } = require('./utils/emailService');

// Strong password rule: at least 8 characters with a letter, a number, and a special character
const PASSWORD_RULE_MESSAGE = 'Password must be at least 8 characters and include a letter, a number, and a special character';
const isStrongPassword = (password) => {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) return false;
  return /[A-Za-z]/.test(password) && /\d/.test(password) && /[^A-Za-z0-9]/.test(password);
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isEmail = (email) => typeof email === 'string' && email.length <= 254 && EMAIL_REGEX.test(email);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hashResetToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Simple in-memory rate limiter (per IP address)
const makeRateLimit = ({ windowMs, max, message }) => {
  const hits = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, 5 * 60 * 1000);
  if (cleanup.unref) cleanup.unref();

  return (req, res, next) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ message });
    }
    next();
  };
};

const loginLimiter = makeRateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many login attempts. Please try again later.' });
const signupLimiter = makeRateLimit({ windowMs: 60 * 60 * 1000, max: 10, message: 'Too many signup attempts. Please try again later.' });
const resetRequestLimiter = makeRateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Too many reset requests. Please try again later.' });
const resetPasswordLimiter = makeRateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many reset attempts. Please try again later.' });
const changePasswordLimiter = makeRateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many password change attempts. Please try again later.' });
const geminiLimiter = makeRateLimit({ windowMs: 60 * 1000, max: 30, message: 'Too many AI requests. Please wait a moment.' });

// File types that users may upload
const ALLOWED_UPLOAD_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/pdf',
  'text/plain', 'text/markdown', 'text/csv',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'
]);

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Basic security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ limit: '5mb', extended: true }));
app.use(cookieParser());

app.use(cors({
  origin: [
    "http://localhost:3000",
    "https://gyan-sync.vercel.app"
  ],
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({ 
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB limit
});

// Connect to MongoDB Atlas or fallback to local MongoDB
const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/gyansync';
mongoose.connect(mongoUri)
  .then(() => console.log('MongoDB connected'))
  .catch(err => {
    console.error('MongoDB connection error:', err);
    console.log('Server will continue without database connection. Some features may not work.');
  });

// Basic routes
app.get('/', (req, res) => {
  res.json({ message: 'GyanSync Backend API' });
});

const jwt = require('jsonwebtoken');
const User = require('./models/User');
const Task = require('./models/Task');
const StudySlot = require('./models/StudySlot');
const Folder = require('./models/Folder');
const StudySession = require('./models/StudySession');

// User authentication routes
app.post('/api/auth/signup', signupLimiter, async (req, res) => {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body.password;

    if (!name || name.length > 100) {
      return res.status(400).json({ message: 'Name is required and must be 100 characters or less' });
    }
    if (!isEmail(email)) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({ message: PASSWORD_RULE_MESSAGE });
    }
    const existingUser = await User.findOne({ email });
    if (existingUser) return res.status(400).json({ message: 'User already exists' });

    const user = new User({ name, email, password, joinDate: new Date().toISOString().split('T')[0] });
    await user.save();

    // Send welcome email
    await sendWelcomeEmail(email, name);

    const token = jwt.sign({ id: user._id, isAdmin: user.isAdmin }, process.env.JWT_SECRET, { expiresIn: '7d' });
    
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    const userResponse = user.toObject();
    delete userResponse.password;
    res.json({ token, user: userResponse });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body.password;
    if (!email || typeof password !== 'string') {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    const user = await User.findOne({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') });
    if (!user) return res.status(400).json({ message: 'Invalid credentials' });

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(400).json({ message: 'Invalid credentials' });

    // Update lastActive timestamp
    user.lastActive = new Date();
    await user.save();

    const token = jwt.sign({ id: user._id, isAdmin: user.isAdmin }, process.env.JWT_SECRET, { expiresIn: '7d' });
    
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    const userResponse = user.toObject();
    delete userResponse.password;
    res.json({ token, user: userResponse });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Middleware to verify JWT
const auth = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '') || req.cookies?.token;
  if (!token) return res.status(401).json({ message: 'No token provided' });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    // Check if token is invalidated (issued before tokensValidAfter)
    const user = await User.findById(decoded.id);
    if (!user) return res.status(401).json({ message: 'User not found' });

    if (user.tokensValidAfter) {
      const tokenIssuedAt = decoded.iat * 1000; // JWT iat is in seconds
      if (tokenIssuedAt < new Date(user.tokensValidAfter).getTime()) {
        return res.status(401).json({ message: 'Session expired' });
      }
    }

    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ message: 'Invalid token' });
  }
};

// Protected route to get user data
app.get('/api/auth/me', auth, async (req, res) => {
  try {
    let user = await User.findById(req.user.id).select('-password');
    
    // Update lastActive on every API call
    user.lastActive = new Date();
    await user.save();
    
    // Check if streak needs to be reset due to missed day
    if (user.lastStudyDate) {
      const lastStudyDate = new Date(user.lastStudyDate);
      const today = new Date();
      
      lastStudyDate.setHours(0, 0, 0, 0);
      today.setHours(0, 0, 0, 0);
      
      const diffTime = Math.abs(today.getTime() - lastStudyDate.getTime());
      const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      
      // If more than 1 day gap, reset streak
      if (diffDays > 1) {
        console.log(`Resetting streak for user ${req.user.id} due to ${diffDays} day gap`);
        user = await User.findByIdAndUpdate(
          req.user.id,
          { streak: 0 },
          { new: true }
        ).select('-password');
      }
    }
    
    res.json({ user });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Logout endpoint - clear lastActive by setting it to null or a past date
app.post('/api/auth/logout', auth, async (req, res) => {
  try {
    res.clearCookie('token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax'
    });

    // Update user to clear lastActive
    await User.findByIdAndUpdate(req.user.id, { lastActive: null });
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Logout from all other sessions
app.post('/api/auth/logout-others', auth, async (req, res) => {
  try {
    // Invalidate all tokens issued before now
    const now = new Date();
    await User.findByIdAndUpdate(req.user.id, { tokensValidAfter: now });
    
    // Wait 1s to ensure new token iat is > tokensValidAfter (handling second truncation)
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Issue a new token for the current session so the user stays logged in
    const user = await User.findById(req.user.id);
    const newToken = jwt.sign({ id: user._id, isAdmin: user.isAdmin }, process.env.JWT_SECRET, { expiresIn: '7d' });
    
    res.cookie('token', newToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    res.json({ message: 'Logged out of other sessions', token: newToken });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Request password reset - generates a reset token
app.post('/api/auth/request-reset', resetRequestLimiter, async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';

    if (!isEmail(email)) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }

    // Check that the email exists in our database
    const user = await User.findOne({ email: new RegExp(`^${escapeRegex(email)}$`, 'i') });
    if (!user) {
      return res.status(404).json({ message: 'No account found with this email address' });
    }

    // Generate a random reset token, valid for 15 minutes only
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    // Store only a hash of the token. The raw token goes to the user by email.
    user.resetToken = hashResetToken(resetToken);
    user.resetTokenExpires = resetTokenExpires;
    await user.save();

    // Send email with reset link
    const emailResult = await sendPasswordResetEmail(user.email, resetToken);

    if (emailResult.success) {
      res.json({ 
        message: 'Password reset link has been sent to your email. The link is valid for 15 minutes.'
      });
    } else {
      // Clear the token so it cannot be used when the email was not sent
      user.resetToken = null;
      user.resetTokenExpires = null;
      await user.save();
      console.error('Password reset email failed:', emailResult.error);
      res.status(500).json({ message: 'Could not send the reset email. Please try again later.' });
    }
  } catch (err) {
    console.error('Reset request error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});


// Reset password with token
app.post('/api/auth/reset-password', resetPasswordLimiter, async (req, res) => {
  try {
    const { token, newPassword, confirmPassword } = req.body;

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' });
    }

    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({ message: PASSWORD_RULE_MESSAGE });
    }

    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      return res.status(400).json({ message: 'This reset link is invalid or has expired. Please request a new one.' });
    }

    // Find user with valid reset token (the token is stored as a hash)
    const user = await User.findOne({
      resetToken: hashResetToken(token),
      resetTokenExpires: { $gt: new Date() }
    });

    if (!user) {
      return res.status(400).json({ message: 'This reset link is invalid or has expired. Please request a new one.' });
    }

    // Update password and end all existing sessions
    user.password = newPassword;
    user.resetToken = null;
    user.resetTokenExpires = null;
    user.tokensValidAfter = new Date();
    await user.save();

    res.json({ message: 'Password reset successfully' });
  } catch (err) {
    console.error('Password reset error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Change password for logged-in users
app.post('/api/auth/change-password', auth, changePasswordLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ message: 'Passwords do not match' });
    }

    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({ message: PASSWORD_RULE_MESSAGE });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Verify current password
    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(400).json({ message: 'Current password is incorrect' });
    }

    // Update password and end all existing sessions
    user.password = newPassword;
    user.tokensValidAfter = new Date();
    await user.save();

    // Wait 1s so the new token is accepted, then issue a fresh token for this session
    await new Promise(resolve => setTimeout(resolve, 1000));
    const newToken = jwt.sign({ id: user._id, isAdmin: user.isAdmin }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', newToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });

    res.json({ message: 'Password changed successfully', token: newToken });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Protected route to update user profile
app.put('/api/auth/profile', auth, async (req, res) => {
  try {
    const { name, major, location, bio, avatar, banner } = req.body;

    // Validate field types and lengths
    const rules = [
      ['name', name, 100],
      ['major', major, 100],
      ['location', location, 100],
      ['bio', bio, 1000],
      ['avatar', avatar, 2 * 1024 * 1024],
      ['banner', banner, 2 * 1024 * 1024]
    ];
    for (const [field, value, maxLength] of rules) {
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.length > maxLength) {
        return res.status(400).json({ message: `Invalid ${field}` });
      }
    }
    if (name !== undefined && !name.trim()) {
      return res.status(400).json({ message: 'Name cannot be empty' });
    }

    // Build update object with only provided fields
    const updateData = {};
    if (name !== undefined) updateData.name = name.trim();
    if (major !== undefined) updateData.major = major;
    if (location !== undefined) updateData.location = location;
    if (bio !== undefined) updateData.bio = bio;
    if (avatar !== undefined) updateData.avatar = avatar;
    if (banner !== undefined) updateData.banner = banner;
    
    const user = await User.findByIdAndUpdate(
      req.user.id,
      updateData,
      { new: true }
    ).select('-password');
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    res.json({ user });
  } catch (err) {
    console.error('Profile update error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Tasks API
app.get('/api/tasks', auth, async (req, res) => {
  try {
    const tasks = await Task.find({ userId: req.user.id });
    const transformedTasks = tasks.map(task => ({
      id: task._id.toString(),
      title: task.title,
      completed: task.completed,
      priority: task.priority,
      category: task.category
    }));
    res.json({ tasks: transformedTasks });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/tasks', auth, async (req, res) => {
  try {
    const { title, priority, category } = req.body;
    const task = new Task({
      userId: req.user.id,
      title,
      completed: false,
      priority: priority || 'medium',
      category: category || 'General'
    });
    await task.save();
    const transformedTask = {
      id: task._id.toString(),
      title: task.title,
      completed: task.completed,
      priority: task.priority,
      category: task.category
    };
    res.json({ task: transformedTask });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.put('/api/tasks/:id', auth, async (req, res) => {
  try {
    const { completed } = req.body;
    const task = await Task.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { completed },
      { new: true }
    );
    if (!task) return res.status(404).json({ message: 'Task not found' });
    
    // Handle streak logic when task is completed (only when transitioning from false to true)
    if (completed === true) {
      const user = await User.findById(req.user.id);
      const today = new Date().toISOString().split('T')[0];
      const lastStudyDate = user.lastStudyDate;
      
      console.log('Streak logic triggered:', { completed, lastStudyDate, today, userStreak: user.streak });
      
      // Only increment streak if this is the first task completion today
      if (lastStudyDate !== today) {
        let newStreak = user.streak || 0;
        
        if (lastStudyDate) {
          const last = new Date(lastStudyDate);
          const todayDate = new Date();
          const lastDate = new Date(lastStudyDate);
          
          // Normalize dates to compare only the date part
          lastDate.setHours(0, 0, 0, 0);
          todayDate.setHours(0, 0, 0, 0);
          
          const diffTime = Math.abs(todayDate.getTime() - lastDate.getTime());
          const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
          
          console.log('Streak calculation:', { diffDays, lastDate, todayDate });
          
          if (diffDays === 1) {
            // Consecutive day - increment streak
            newStreak += 1;
            console.log('Consecutive day - incrementing to:', newStreak);
          } else if (diffDays > 1) {
            // Gap in streak - reset to 1
            newStreak = 1;
            console.log('Gap in streak - resetting to 1');
          }
        } else {
          // First time - start streak at 1
          newStreak = 1;
          console.log('First task ever - starting streak at 1');
        }
        
        // Update user with new streak and today's date
        console.log('Updating user streak to:', newStreak);
        await User.findByIdAndUpdate(req.user.id, {
          streak: newStreak,
          lastStudyDate: today
        });
      } else {
        console.log('Already studied today - not incrementing streak');
      }
    }
    
    const transformedTask = {
      id: task._id.toString(),
      title: task.title,
      completed: task.completed,
      priority: task.priority,
      category: task.category
    };
    res.json({ task: transformedTask });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/api/tasks/:id', auth, async (req, res) => {
  try {
    const task = await Task.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!task) return res.status(404).json({ message: 'Task not found' });
    res.json({ message: 'Task deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Study Slots API
app.get('/api/slots', auth, async (req, res) => {
  try {
    const slots = await StudySlot.find({ userId: req.user.id });
    const transformedSlots = slots.map(slot => ({
      id: slot._id.toString(),
      day: slot.day,
      startTime: slot.startTime,
      endTime: slot.endTime,
      subject: slot.subject,
      color: slot.color
    }));
    res.json({ slots: transformedSlots });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/slots', auth, async (req, res) => {
  try {
    const { day, startTime, endTime, subject, color } = req.body;
    const slot = new StudySlot({
      userId: req.user.id,
      day: day || 'Today',
      startTime,
      endTime,
      subject,
      color: color || 'indigo'
    });
    await slot.save();
    const transformedSlot = {
      id: slot._id.toString(),
      day: slot.day,
      startTime: slot.startTime,
      endTime: slot.endTime,
      subject: slot.subject,
      color: slot.color
    };
    res.json({ slot: transformedSlot });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/api/slots/:id', auth, async (req, res) => {
  try {
    const slot = await StudySlot.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!slot) return res.status(404).json({ message: 'Slot not found' });
    res.json({ message: 'Slot deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Folders API
app.get('/api/folders', auth, async (req, res) => {
  try {
    const folders = await Folder.find({ userId: req.user.id });
    const transformedFolders = folders.map(folder => ({
      id: folder._id.toString(),
      name: folder.name,
      files: folder.files.map(file => ({
        id: file.id,
        name: file.name,
        type: file.type,
        size: file.size,
        date: file.date
      }))
    }));
    res.json({ folders: transformedFolders });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/folders', auth, async (req, res) => {
  try {
    const { name } = req.body;
    const folder = new Folder({
      userId: req.user.id,
      name,
      files: []
    });
    await folder.save();
    const transformedFolder = {
      id: folder._id.toString(),
      name: folder.name,
      files: []
    };
    res.json({ folder: transformedFolder });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/api/folders/:id', auth, async (req, res) => {
  try {
    const folder = await Folder.findOneAndDelete({ _id: req.params.id, userId: req.user.id });
    if (!folder) return res.status(404).json({ message: 'Folder not found' });
    res.json({ message: 'Folder deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Files API
app.post('/api/folders/:folderId/files', auth, upload.single('file'), async (req, res) => {
  try {
    const folder = await Folder.findOne({ _id: req.params.folderId, userId: req.user.id });
    if (!folder) return res.status(404).json({ message: 'Folder not found' });

    // Get file from request
    if (!req.file) return res.status(400).json({ message: 'No file provided' });

    // Generate unique file ID
    const fileId = `file_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    // Convert file buffer to base64
    const fileData = req.file.buffer.toString('base64');
    
    // Calculate file size in human readable format
    const sizeInBytes = req.file.size;
    let sizeStr = '0 B';
    if (sizeInBytes < 1024) {
      sizeStr = `${sizeInBytes} B`;
    } else if (sizeInBytes < 1024 * 1024) {
      sizeStr = `${(sizeInBytes / 1024).toFixed(2)} KB`;
    } else {
      sizeStr = `${(sizeInBytes / (1024 * 1024)).toFixed(2)} MB`;
    }
    
    if (!ALLOWED_UPLOAD_TYPES.has(req.file.mimetype)) {
      return res.status(400).json({ message: 'This file type is not allowed' });
    }

    // Create file object
    const newFile = {
      id: fileId,
      name: req.file.originalname,
      type: req.file.mimetype,
      size: sizeStr,
      date: new Date().toISOString().split('T')[0],
      data: fileData // Store base64 encoded file data
    };

    folder.files.push(newFile);
    await folder.save();

    const transformedFolder = {
      id: folder._id.toString(),
      name: folder.name,
      files: folder.files.map(file => ({
        id: file.id,
        name: file.name,
        type: file.type,
        size: file.size,
        date: file.date
        // Note: data is not sent to frontend in the list view
      }))
    };
    res.json({ folder: transformedFolder });
  } catch (err) {
    console.error('File upload error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get file content (for preview/download)
app.get('/api/folders/:folderId/files/:fileId', auth, async (req, res) => {
  try {
    const folder = await Folder.findOne({ _id: req.params.folderId, userId: req.user.id });
    if (!folder) return res.status(404).json({ message: 'Folder not found' });

    const file = folder.files.find(f => f.id === req.params.fileId);
    if (!file) return res.status(404).json({ message: 'File not found' });

    // Convert base64 back to buffer and send
    const fileBuffer = Buffer.from(file.data, 'base64');
    const safeName = (file.name || 'file').replace(/[^\w.\- ]/g, '_');
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.send(fileBuffer);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Get file for preview (returns base64)
app.get('/api/folders/:folderId/files/:fileId/preview', auth, async (req, res) => {
  try {
    const folder = await Folder.findOne({ _id: req.params.folderId, userId: req.user.id });
    if (!folder) return res.status(404).json({ message: 'Folder not found' });

    const file = folder.files.find(f => f.id === req.params.fileId);
    if (!file) return res.status(404).json({ message: 'File not found' });

    res.json({
      id: file.id,
      name: file.name,
      type: file.type,
      size: file.size,
      data: `data:${file.type};base64,${file.data}`
    });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/api/folders/:folderId/files/:fileId', auth, async (req, res) => {
  try {
    const folder = await Folder.findOne({ _id: req.params.folderId, userId: req.user.id });
    if (!folder) return res.status(404).json({ message: 'Folder not found' });

    const fileIndex = folder.files.findIndex(f => f.id === req.params.fileId);
    if (fileIndex === -1) return res.status(404).json({ message: 'File not found' });

    folder.files.splice(fileIndex, 1);
    await folder.save();

    res.json({ message: 'File deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Study Sessions API
app.post('/api/study-sessions/start', auth, async (req, res) => {
  try {
    const startTime = new Date();
    const sessionData = {
      userId: req.user.id,
      startTime: startTime,
      date: startTime.toISOString().split('T')[0]
    };
    // Store in memory for this user (will be completed on end)
    res.json({ sessionId: `session_${req.user.id}_${Date.now()}`, startTime });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/api/study-sessions/end', auth, async (req, res) => {
  try {
    const { startTime } = req.body;
    const endTime = new Date();
    const start = new Date(startTime);
    const duration = Math.round((endTime - start) / 60000); // Convert to minutes

    if (duration < 1) {
      return res.status(400).json({ message: 'Session too short' });
    }

    // Create study session record
    const session = new StudySession({
      userId: req.user.id,
      date: endTime.toISOString().split('T')[0],
      duration: duration,
      startTime: start,
      endTime: endTime
    });

    await session.save();

    // Update user's total study minutes
    const user = await User.findById(req.user.id);
    user.totalStudyMinutes = (user.totalStudyMinutes || 0) + duration;
    await user.save();

    res.json({ session, totalMinutes: user.totalStudyMinutes });
  } catch (err) {
    console.error('Session error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get study statistics
app.get('/api/statistics', auth, async (req, res) => {
  try {
    const { days = 7 } = req.query;
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - parseInt(days));
    const startDateStr = startDate.toISOString().split('T')[0];

    // Get study sessions for the time range
    const sessions = await StudySession.find({
      userId: req.user.id,
      date: { $gte: startDateStr }
    }).sort({ date: 1 });

    // Group by date
    const studyDataByDate = {};
    sessions.forEach(session => {
      if (!studyDataByDate[session.date]) {
        studyDataByDate[session.date] = 0;
      }
      studyDataByDate[session.date] += session.duration;
    });

    // Format for chart (fill missing dates with 0)
    const chartData = [];
    for (let i = parseInt(days) - 1; i >= 0; i--) {
      const date = new Date();
      date.setDate(date.getDate() - i);
      const dateStr = date.toISOString().split('T')[0];
      const minutesOnDate = studyDataByDate[dateStr] || 0;
      const hoursOnDate = (minutesOnDate / 60).toFixed(2);

      chartData.push({
        date: dateStr,
        hours: parseFloat(hoursOnDate),
        minutes: minutesOnDate,
        displayDate: date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
      });
    }

    // Calculate total hours
    const totalMinutes = sessions.reduce((sum, session) => sum + session.duration, 0);
    const totalHours = (totalMinutes / 60).toFixed(2);

    // Get user data for other stats
    const user = await User.findById(req.user.id);
    const tasks = await Task.find({ userId: req.user.id });
    const completedTasks = tasks.filter(t => t.completed).length;
    const totalTasks = tasks.length;
    const successRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    res.json({
      chartData,
      totalHours,
      totalMinutes,
      successRate,
      streak: user.streak,
      completedTasks,
      totalTasks
    });
  } catch (err) {
    console.error('Statistics error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get total study hours for profile
app.get('/api/study-hours', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    const totalMinutes = user.totalStudyMinutes || 0;
    const totalHours = (totalMinutes / 60).toFixed(1);

    res.json({ totalHours, totalMinutes });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ===== ADMIN ENDPOINTS =====

// Get all users for admin
app.get('/api/admin/users', auth, async (req, res) => {
  try {
    // Check if user is admin
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || !adminUser.isAdmin) {
      return res.status(403).json({ message: 'Unauthorized - Admin access required' });
    }

    const users = await User.find().select('-password');
    res.json({ users });
  } catch (err) {
    console.error('Get users error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get admin statistics
app.get('/api/admin/statistics', auth, async (req, res) => {
  try {
    // Check if user is admin
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || !adminUser.isAdmin) {
      return res.status(403).json({ message: 'Unauthorized - Admin access required' });
    }

    const users = await User.find();
    const tasks = await Task.find();
    
    const totalStudents = users.length;
    const activeStudents = users.filter(u => {
      // Consider a student active if they have studied today
      if (!u.lastStudyDate) return false;
      const lastStudy = new Date(u.lastStudyDate);
      const today = new Date();
      const isToday = lastStudy.toDateString() === today.toDateString();
      return isToday;
    }).length;

    const avgStreak = totalStudents > 0 
      ? Math.round(users.reduce((acc, u) => acc + (u.streak || 0), 0) / totalStudents)
      : 0;

    // Calculate growth rate (new users in last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const newUsersLastMonth = users.filter(u => new Date(u.createdAt) > thirtyDaysAgo).length;
    const growthRate = totalStudents > 0 ? ((newUsersLastMonth / totalStudents) * 100).toFixed(1) : 0;

    // Monthly user growth data (last 4 months)
    const monthlyData = [];
    for (let i = 3; i >= 0; i--) {
      const targetDate = new Date();
      targetDate.setMonth(targetDate.getMonth() - i);
      const monthStart = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
      const monthEnd = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);
      
      const usersInMonth = users.filter(u => {
        const userDate = new Date(u.createdAt);
        return userDate >= monthStart && userDate <= monthEnd;
      }).length;

      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      monthlyData.push({
        name: monthNames[targetDate.getMonth()],
        users: users.filter(u => new Date(u.createdAt) <= monthEnd).length
      });
    }

    res.json({
      totalStudents,
      activeStudents,
      avgStreak,
      growthRate: `+${growthRate}%`,
      monthlyData
    });
  } catch (err) {
    console.error('Admin statistics error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Get currently active users (logged in within last 5 minutes)
app.get('/api/admin/active-users', auth, async (req, res) => {
  try {
    // Check if user is admin
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || !adminUser.isAdmin) {
      return res.status(403).json({ message: 'Unauthorized - Admin access required' });
    }

    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
    const activeUsers = await User.countDocuments({
      lastActive: { $gte: fiveMinutesAgo }
    });

    res.json({
      activeNow: activeUsers
    });
  } catch (err) {
    console.error('Active users error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Register student (Admin only)
app.post('/api/admin/register-student', auth, async (req, res) => {
  try {
    // Check if user is admin
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || !adminUser.isAdmin) {
      return res.status(403).json({ message: 'Unauthorized - Admin access required' });
    }

    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body.password;
    const major = typeof req.body.major === 'string' ? req.body.major.trim() : 'Not Set';

    if (!name || name.length > 100) {
      return res.status(400).json({ message: 'Name is required and must be 100 characters or less' });
    }
    if (!isEmail(email)) {
      return res.status(400).json({ message: 'Please enter a valid email address' });
    }
    if (!isStrongPassword(password)) {
      return res.status(400).json({ message: PASSWORD_RULE_MESSAGE });
    }

    // Check if email already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ message: 'Email already registered' });
    }

    // Create new user
    const newUser = new User({
      name,
      email,
      password,
      major: major || 'Not Set',
      isAdmin: false,
      streak: 0,
      totalStudyMinutes: 0,
      bio: 'Welcome to GyanSync!',
      joinDate: new Date().toISOString().split('T')[0]
    });

    await newUser.save();

    const userResponse = newUser.toObject();
    delete userResponse.password;

    res.json({ user: userResponse, message: 'Student registered successfully' });
  } catch (err) {
    console.error('Student registration error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Delete user (Admin only)
app.delete('/api/admin/users/:id', auth, async (req, res) => {
  try {
    // Check if user is admin
    const adminUser = await User.findById(req.user.id);
    if (!adminUser || !adminUser.isAdmin) {
      return res.status(403).json({ message: 'Unauthorized - Admin access required' });
    }

    const user = await User.findByIdAndDelete(req.params.id);
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Also delete user's tasks and study sessions
    await Task.deleteMany({ userId: req.params.id });
    const StudySession = mongoose.model('StudySession');
    await StudySession.deleteMany({ userId: req.params.id });

    res.json({ message: 'User deleted successfully' });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Gemini API proxy: keeps the API key on the server and requires a logged-in user
app.post('/api/gemini', auth, geminiLimiter, async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error('Gemini error: GEMINI_API_KEY is not set');
      return res.status(500).json({ message: 'AI service is not configured' });
    }

    const rawHistory = Array.isArray(req.body.history) ? req.body.history : [];
    if (rawHistory.length === 0 || rawHistory.length > 40) {
      return res.status(400).json({ message: 'Invalid chat history' });
    }

    const history = [];
    for (const item of rawHistory) {
      if (!item || (item.role !== 'user' && item.role !== 'model') || !Array.isArray(item.parts)) {
        return res.status(400).json({ message: 'Invalid chat history' });
      }
      const text = item.parts.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('');
      if (!text || text.length > 8000) {
        return res.status(400).json({ message: 'Invalid chat message' });
      }
      history.push({ role: item.role, parts: [{ text }] });
    }

    const model = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const geminiRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: history,
        systemInstruction: {
          parts: [{ text: 'You are a helpful study assistant. Provide concise, encouraging academic advice, explain difficult concepts, and help students organize their study time. Keep responses friendly and motivating.' }]
        }
      })
    });

    if (!geminiRes.ok) {
      const errText = await geminiRes.text();
      console.error('Gemini API error:', geminiRes.status, errText.slice(0, 300));
      return res.status(502).json({ message: 'AI service error' });
    }

    const data = await geminiRes.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map(p => p.text || '').join('');
    res.json({ response: text || "I'm sorry, I couldn't process that." });
  } catch (err) {
    console.error('Gemini proxy error:', err.message);
    res.status(500).json({ message: 'Server error' });
  }
});

// Handle body and upload size errors without leaking details
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ message: 'File is too large. Maximum size is 10MB.' });
  }
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ message: 'Request is too large' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ message: 'Invalid request body' });
  }
  console.error('Unhandled error:', err && err.message);
  res.status(500).json({ message: 'Server error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;