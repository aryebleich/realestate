'use strict';
// Sign up, sign in with email and password, email verification and password reset.
// Google sign-in stays in server.js; both end in the same kind of session.

const express = require('express');
const store = require('../db');
const accounts = require('../lib/accounts');
const { safeReturnTo } = require('../lib/auth');
const { limiter } = require('./public-ops');

module.exports = function accountRoutes({ auth, publicBaseUrl, siteName, adminEmails = [], requireEmailVerification = false }) {
  const r = express.Router();
  const ctx = { publicBaseUrl, siteName };
  const loginIp = limiter({ windowMs: 15 * 60_000, max: 20 });
  const loginEmail = limiter({ windowMs: 15 * 60_000, max: 8 });
  const signupIp = limiter({ windowMs: 60 * 60_000, max: 10 });
  const mailIp = limiter({ windowMs: 60 * 60_000, max: 10 });
  // Send queued mail right away when SMTP is set (the job runner retries anything that fails).
  const flushMail = () => { if (process.env.SMTP_URL) require('../lib/notify').sendOutbox().catch(() => {}); };
  const startSession = (req, res, user) => {
    if (req.sessionToken) store.deleteSession(req.sessionToken); // no session fixation
    auth.setSessionCookie(res, store.createSession(user.id));
  };
  const noRef = (res) => res.set('Referrer-Policy', 'no-referrer').set('Cache-Control', 'no-store');

  const renderLogin = (req, res, extra = {}) => res.render('login', {
    title: 'Sign in', next: safeReturnTo(req.body?.next || req.query.next || '/app'), error: req.query.error || '', email: '',
    notice: req.query.verified === '1' ? 'Email confirmed. Sign in to continue.' : req.query.reset === '1' ? 'Password changed. Sign in with your new password.' : '',
    ...extra,
  });

  r.get('/login', (req, res) => {
    if (req.user) return res.redirect(303, safeReturnTo(req.query.next || '/app'));
    renderLogin(req, res);
  });
  r.post('/login', (req, res) => {
    const email = accounts.normEmail(req.body.email);
    if (!loginIp(req.ip) || !loginEmail(email)) {
      return res.status(429).render('login', { title: 'Sign in', next: safeReturnTo(req.body.next), email, notice: '', error: 'Too many attempts. Wait 15 minutes and try again, or reset your password.' });
    }
    const user = accounts.signIn(email, req.body.password);
    if (!user) return res.status(401).render('login', { title: 'Sign in', next: safeReturnTo(req.body.next), email, notice: '', error: 'That email and password do not match an account.' });
    startSession(req, res, user);
    res.redirect(303, safeReturnTo(req.body.next || '/app'));
  });

  r.get('/signup', (req, res) => {
    if (req.user) return res.redirect(303, '/app');
    res.render('signup', { title: 'Create your account', errors: [], form: {}, next: safeReturnTo(req.query.next || '/app'), minLen: accounts.MIN_LEN });
  });
  r.post('/signup', (req, res, next) => {
    if (req.body.website) return res.redirect(303, '/'); // honeypot
    if (!signupIp(req.ip)) return res.status(429).render('error', { title: 'Too many sign-ups', message: 'Please try again in an hour.' });
    try {
      const out = accounts.signUp({ name: req.body.name, email: req.body.email, password: req.body.password }, { ...ctx, sendLink: requireEmailVerification });
      if (!requireEmailVerification) {
        // Open access: the new account is signed in straight away. Admin rights and links to
        // owner / resident / vendor records still wait for a proven email (Google or a reset link).
        if (!out.created) {
          const e = new Error('exists'); e.status = 400;
          e.errors = ['An account with this email already exists. Sign in, or use "Forgot password?" to reset it.'];
          throw e;
        }
        startSession(req, res, out.user);
        return res.redirect(303, safeReturnTo(req.body.next || '/app'));
      }
      flushMail();
      // The same page either way, so the form can't reveal who has an account.
      noRef(res).render('check-email', { title: 'Check your email', email: accounts.normEmail(req.body.email), kind: 'verify', created: out.created });
    } catch (err) {
      if (err.status !== 400) return next(err);
      res.status(400).render('signup', { title: 'Create your account', errors: err.errors, form: { name: req.body.name, email: req.body.email }, next: safeReturnTo(req.body.next), minLen: accounts.MIN_LEN });
    }
  });

  r.get('/verify-email', (req, res) => {
    noRef(res);
    const user = accounts.verifyEmail(String(req.query.token || ''), { adminEmails });
    if (!user) return res.status(400).render('error', { title: 'Link expired', message: 'This confirmation link has expired or was already used. Sign in and ask for a new one.' });
    res.redirect(303, req.user && req.user.id === user.id ? '/app?verified=1' : '/login?verified=1');
  });
  r.post('/verify-email/resend', auth.requireUser, (req, res) => {
    if (!req.user.email_verified_at && mailIp(`v:${req.user.id}`)) { accounts.sendVerification(req.user, ctx); flushMail(); }
    noRef(res).render('check-email', { title: 'Check your email', email: req.user.email, kind: 'verify', created: true });
  });

  r.get('/forgot-password', (req, res) => res.render('forgot-password', { title: 'Reset your password', email: '' }));
  r.post('/forgot-password', (req, res) => {
    const email = accounts.normEmail(req.body.email);
    if (mailIp(req.ip) && loginEmail(`reset:${email}`)) { accounts.requestReset(email, ctx); flushMail(); }
    noRef(res).render('check-email', { title: 'Check your email', email, kind: 'reset', created: true });
  });
  r.get('/reset-password', (req, res) => {
    noRef(res);
    const token = String(req.query.token || '');
    if (!accounts.peekToken(token, 'reset_password')) return res.status(400).render('error', { title: 'Link expired', message: 'This reset link has expired or was already used. Ask for a new one from the sign-in page.' });
    res.render('reset-password', { title: 'Choose a new password', token, errors: [], minLen: accounts.MIN_LEN });
  });
  r.post('/reset-password', (req, res, next) => {
    noRef(res);
    try {
      accounts.resetPassword(String(req.body.token || ''), req.body.password, { adminEmails });
      if (req.sessionToken) { store.deleteSession(req.sessionToken); auth.clearSessionCookie(res); }
      res.redirect(303, '/login?reset=1');
    } catch (err) {
      if (err.status !== 400) return next(err);
      res.status(400).render('reset-password', { title: 'Choose a new password', token: String(req.body.token || ''), errors: err.errors, minLen: accounts.MIN_LEN });
    }
  });

  r.post('/settings/password', auth.requireUser, (req, res, next) => {
    try {
      accounts.changePassword(req.user.id, { current: req.body.current_password, password: req.body.password }, { keepSessionToken: req.sessionToken });
      res.redirect(303, '/settings?password=1');
    } catch (err) {
      if (err.status !== 400) return next(err);
      res.status(400).render('settings', { title: 'Settings', settings: store.getSettings(req.user.id), saved: false, passwordSaved: false, passwordErrors: err.errors, minLen: accounts.MIN_LEN });
    }
  });

  return r;
};
