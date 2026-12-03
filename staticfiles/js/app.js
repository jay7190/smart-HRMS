// Client Application State
let appState = {
    employees: [],
    departments: [],
    shifts: [],
    careers: [],
    stats: {},
    settings: { org_name: 'Smart HRMS', timezone: 'IST', shift_start: '09:00', grace_period: 5 },
    activePage: 'dashboard',
    activeClockUser: null,
    clockTimer: null,
    theme: 'dark',
    currentUser: null,
    notificationsRead: false,
    lastNotifSignature: ''
};

// Escape HTML to prevent XSS when rendering dynamic data
function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Read CSRF token from cookie or meta tag
function getCsrfToken() {
    const cookieMatch = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (cookieMatch) return decodeURIComponent(cookieMatch[1]);
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.getAttribute('content') : '';
}

// Per-tab session storage helpers (keeps Admin & Employee tabs isolated in same browser)
function getTabAuthToken() {
    return sessionStorage.getItem('hrms_auth_token') || '';
}

function setTabSession(user, token) {
    if (token) sessionStorage.setItem('hrms_auth_token', token);
    if (user) sessionStorage.setItem('currentUser', JSON.stringify(user));
}

function clearTabSession() {
    sessionStorage.removeItem('hrms_auth_token');
    sessionStorage.removeItem('currentUser');
    localStorage.removeItem('currentUser');
}

// Wrapper for API calls with CSRF token, per-tab auth token, & session expiry handling
async function apiFetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    headers.set('X-Tab-Auth', '1');
    const token = getTabAuthToken();
    if (token) {
        headers.set('X-HRMS-Token', token);
    }
    if (!['GET', 'HEAD', 'OPTIONS', 'TRACE'].includes(method)) {
        const csrfToken = getCsrfToken();
        if (csrfToken) headers.set('X-CSRFToken', csrfToken);
    }
    const response = await fetch(url, {
        credentials: 'same-origin',
        ...options,
        headers
    });
    if (response.status === 401 && appState.currentUser) {
        clearTabSession();
        appState.currentUser = null;
        appState.activeClockUser = null;
        document.getElementById('login-overlay-page').classList.add('active');
        showToast('Your session has expired. Please log in again.', 'warning');
    }
    return response;
}

// Local date helpers (avoid UTC off-by-one issues)
function getLocalDateStr(d = new Date()) {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function parseLocalDate(dateStr) {
    if (!dateStr) return null;
    const parts = String(dateStr).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
    return new Date(parts[0], parts[1] - 1, parts[2]);
}

// DOM Content Loaded
document.addEventListener('DOMContentLoaded', () => {
    initApp();
    setupEventListeners();
});

// Unified Toast Notification Helper
function showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }

    const normalizedType = type === 'error' ? 'danger' : type;
    const toast = document.createElement('div');
    toast.className = `toast ${normalizedType} toast-${normalizedType}`;

    let iconName = 'info';
    if (normalizedType === 'success') iconName = 'check-circle';
    if (normalizedType === 'warning') iconName = 'alert-triangle';
    if (normalizedType === 'danger') iconName = 'alert-circle';

    toast.innerHTML = `
        <i data-lucide="${iconName}"></i>
        <span>${escapeHtml(message)}</span>
        <button class="toast-close" type="button" aria-label="Close"><i data-lucide="x"></i></button>
    `;

    container.appendChild(toast);
    if (window.lucide) lucide.createIcons();

    toast.querySelector('.toast-close').addEventListener('click', () => {
        toast.remove();
    });

    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => {
            if (toast.parentElement) toast.remove();
        }, 300);
    }, 4200);
}

// Initialize Application
async function initApp() {
    const savedTheme = localStorage.getItem('theme') || 'dark';
    selectTheme(savedTheme);

    await checkSession();
    startCurrentTimeTicker();
    setupMobileSidebar();
    if (window.lucide) lucide.createIcons();
}

function getPageIdFromPath() {
    const path = window.location.pathname;
    if (path.includes('/dashboard')) return 'dashboard';
    if (path.includes('/employees')) return 'employees';
    if (path.includes('/profile')) return 'profile';
    if (path.includes('/leave-manager')) return 'leave';
    if (path.includes('/attendance')) return 'attendance';
    if (path.includes('/payroll')) return 'payroll';
    if (path.includes('/careers')) return 'careers';
    if (path.includes('/audit-logs')) return 'audit-logs';
    if (path.includes('/settings')) return 'settings';
    return null;
}

async function loadAuthenticatedBootstrapData() {
    await Promise.all([
        fetchDepartments(),
        fetchShifts(),
        fetchSettings()
    ]);
    if (appState.currentUser && appState.currentUser.role === 'admin') {
        await fetchEmployees();
    } else if (appState.currentUser) {
        await fetchMyEmployeeRecord();
    }
}

async function fetchMyEmployeeRecord() {
    if (!appState.currentUser || appState.currentUser.role !== 'employee') return;
    try {
        const response = await apiFetch(`/api/employees/${appState.currentUser.id}/`);
        if (response.ok) {
            const emp = await response.json();
            appState.employees = [emp];
            appState.activeClockUser = emp;
        }
    } catch (e) {
        console.error('Failed to load employee record:', e);
    }
}

// Check server-verified per-tab session
async function checkSession() {
    localStorage.removeItem('currentUser');
    if (!getTabAuthToken()) {
        clearTabSession();
        appState.currentUser = null;
        document.getElementById('login-overlay-page').classList.add('active');
        return;
    }

    try {
        const res = await apiFetch('/api/me/');
        if (!res.ok) {
            clearTabSession();
            appState.currentUser = null;
            document.getElementById('login-overlay-page').classList.add('active');
            return;
        }

        const user = await res.json();
        appState.currentUser = user;
        sessionStorage.setItem('currentUser', JSON.stringify(user));
        document.getElementById('login-overlay-page').classList.remove('active');

        await loadAuthenticatedBootstrapData();
        applyUserRoleUI();

        const initialPage = getPageIdFromPath();
        const adminPages = ['dashboard', 'employees', 'payroll', 'careers', 'audit-logs'];
        if (initialPage) {
            if (user.role !== 'admin' && adminPages.includes(initialPage)) {
                openPage('profile', false);
                window.history.replaceState({ pageId: 'profile' }, '', '/profile/');
            } else {
                openPage(initialPage, false);
            }
        } else if (user.role === 'admin') {
            openPage('dashboard', false);
            window.history.replaceState({ pageId: 'dashboard' }, '', '/dashboard/');
        } else {
            openPage('profile', false);
            window.history.replaceState({ pageId: 'profile' }, '', '/profile/');
        }

        // Ensure notifications load even when initial page isn't dashboard
        if (appState.activePage !== 'dashboard') {
            refreshDashboard();
        }
    } catch (e) {
        console.error('Session verification failed:', e);
        document.getElementById('login-overlay-page').classList.add('active');
    }
}

// 1. EVENT LISTENERS SETUP
function setupEventListeners() {
    document.getElementById('login-form').addEventListener('submit', handleLogin);
    document.getElementById('btn-logout').addEventListener('click', handleLogout);

    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', () => {
            const pageId = item.getAttribute('data-page');
            openPage(pageId);
        });
    });

    window.addEventListener('popstate', () => {
        const initialPage = getPageIdFromPath();
        if (initialPage && appState.currentUser) {
            const adminPages = ['dashboard', 'employees', 'payroll', 'careers', 'audit-logs'];
            if (appState.currentUser.role !== 'admin' && adminPages.includes(initialPage)) {
                openPage('profile', false);
            } else {
                openPage(initialPage, false);
            }
        } else if (appState.currentUser) {
            openPage(appState.currentUser.role === 'admin' ? 'dashboard' : 'profile', false);
        }
    });

    const kpiCareers = document.querySelector('.kpi-card.green-glow');
    if (kpiCareers) {
        kpiCareers.style.cursor = 'pointer';
        kpiCareers.addEventListener('click', () => {
            if (appState.currentUser && appState.currentUser.role === 'admin') {
                openPage('careers');
            }
        });
    }

    document.getElementById('theme-toggle-btn').addEventListener('click', () => {
        const currentTheme = document.documentElement.getAttribute('data-theme');
        const nextTheme = currentTheme === 'dark' ? 'light' : 'dark';
        selectTheme(nextTheme);
    });

    setupDropdown('notification-btn', 'notification-dropdown');
    setupDropdown('user-menu-btn', 'user-dropdown');

    // User menu "My Profile" action
    const userProfileLink = document.getElementById('user-menu-profile-link');
    if (userProfileLink) {
        userProfileLink.addEventListener('click', () => {
            document.getElementById('user-dropdown').classList.remove('active');
            if (!appState.currentUser) return;
            if (appState.currentUser.role === 'admin') {
                openAdminProfileModal();
            } else {
                openPage('profile');
            }
        });
    }

    // Global Search Trigger (admin only)
    document.getElementById('global-search').addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase().trim();
        if (appState.currentUser && appState.currentUser.role === 'admin') {
            if (query || appState.activePage === 'employees') {
                if (appState.activePage !== 'employees') {
                    openPage('employees');
                }
                document.getElementById('employee-search-input').value = query;
                filterEmployees();
            }
        }
    });

    // Employee filters
    document.getElementById('employee-search-input').addEventListener('input', filterEmployees);
    document.getElementById('employee-dept-filter').addEventListener('change', filterEmployees);
    document.getElementById('employee-status-filter').addEventListener('change', filterEmployees);

    // Employee view toggles
    document.getElementById('view-grid-btn').addEventListener('click', () => toggleEmployeeView('grid'));
    document.getElementById('view-list-btn').addEventListener('click', () => toggleEmployeeView('list'));

    // Employee modals
    document.getElementById('btn-open-add-employee-modal').addEventListener('click', () => openEmployeeModal(false));
    document.getElementById('employee-modal-close').addEventListener('click', closeEmployeeModal);
    document.getElementById('employee-modal-cancel').addEventListener('click', closeEmployeeModal);
    document.getElementById('employee-form').addEventListener('submit', saveEmployeeForm);
    document.getElementById('profile-modal-close').addEventListener('click', () => {
        document.getElementById('profile-modal').classList.remove('active');
    });

    // Careers Modal Triggers
    document.getElementById('btn-open-add-career-modal').addEventListener('click', () => openCareerModal(false));
    document.getElementById('career-modal-close').addEventListener('click', closeCareerModal);
    document.getElementById('career-modal-cancel').addEventListener('click', closeCareerModal);
    document.getElementById('career-form').addEventListener('submit', saveCareerForm);

    // Clock Widget simulation selectors & buttons
    document.getElementById('clock-employee-select').addEventListener('change', (e) => {
        const empId = e.target.value;
        if (empId) {
            appState.activeClockUser = appState.employees.find(emp => emp.id == empId);
            updateClockWidgetStatus();
        } else {
            appState.activeClockUser = null;
            resetClockWidget();
        }
    });

    document.getElementById('btn-clock-in').addEventListener('click', clockInActiveUser);
    document.getElementById('btn-clock-out').addEventListener('click', clockOutActiveUser);

    // Attendance View Selector
    document.getElementById('attendance-view-emp-select').addEventListener('change', (e) => {
        const empId = e.target.value;
        if (empId) {
            renderAttendanceCalendar(empId);
        }
    });

    // Leave request submission
    document.getElementById('leave-application-form').addEventListener('submit', submitLeaveForm);

    // Payroll generation
    document.getElementById('payroll-emp-select').addEventListener('change', (e) => {
        populatePayrollMonthsForEmployee(e.target.value);
    });
    document.getElementById('payroll-generation-form').addEventListener('submit', generatePayrollSlip);
    document.getElementById('btn-payroll-back').addEventListener('click', resetPayrollView);

    // Change Password Modal Event Listeners
    const closePwdBtn = document.getElementById('change-password-modal-close');
    if (closePwdBtn) closePwdBtn.addEventListener('click', closeChangePasswordModal);
    const cancelPwdBtn = document.getElementById('change-password-modal-cancel');
    if (cancelPwdBtn) cancelPwdBtn.addEventListener('click', closeChangePasswordModal);
    const pwdForm = document.getElementById('change-password-form');
    if (pwdForm) pwdForm.addEventListener('submit', submitChangePasswordForm);

    // Settings save (persisted to backend)
    document.getElementById('save-settings-btn').addEventListener('click', saveSettings);

    // Admin Audit Log filters & refresh
    const auditSearch = document.getElementById('audit-search-input');
    if (auditSearch) auditSearch.addEventListener('input', loadAuditLogs);
    const auditModule = document.getElementById('audit-module-filter');
    if (auditModule) auditModule.addEventListener('change', loadAuditLogs);
    const auditStatus = document.getElementById('audit-status-filter');
    if (auditStatus) auditStatus.addEventListener('change', loadAuditLogs);
    const auditRefresh = document.getElementById('btn-refresh-audit-logs');
    if (auditRefresh) auditRefresh.addEventListener('click', loadAuditLogs);

    // Clear notifications trigger
    document.getElementById('clear-notifications').addEventListener('click', (e) => {
        e.preventDefault();
        appState.notificationsRead = true;
        const badge = document.querySelector('.notification-badge');
        if (badge) badge.classList.add('hidden');
        document.querySelectorAll('.notification-item').forEach(item => item.classList.remove('unread'));
        showToast('All notifications marked as read.', 'info');
    });

    // Close modals/dropdowns/mobile drawer on Escape
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            closeEmployeeModal();
            closeCareerModal();
            closeChangePasswordModal();
            document.getElementById('profile-modal').classList.remove('active');
            document.querySelectorAll('.dropdown-menu').forEach(m => m.classList.remove('active'));
            closeMobileSidebar();
        }
    });
}

// Session handler functions
async function handleLogin(e) {
    e.preventDefault();
    const email = document.getElementById('login-email-input').value.trim();
    const password = document.getElementById('login-password-input').value;

    try {
        const response = await apiFetch('/api/login/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });
        const data = await response.json();

        if (response.ok) {
            const { token, status: _st, ...userObj } = data;
            setTabSession(userObj, token);
            appState.currentUser = userObj;
            appState.notificationsRead = false;
            appState.lastNotifSignature = '';
            document.getElementById('login-form').reset();
            document.getElementById('login-overlay-page').classList.remove('active');

            await loadAuthenticatedBootstrapData();
            applyUserRoleUI();
            showToast(`Logged in successfully as ${userObj.name}!`, 'success');

            if (userObj.role === 'admin') {
                openPage('dashboard');
            } else {
                openPage('profile');
                refreshDashboard();
            }
        } else {
            showToast(data.message || 'Login failed. Please verify credentials.', 'danger');
        }
    } catch (err) {
        showToast('Connection to backend failed.', 'danger');
        console.error(err);
    }
}

async function handleLogout() {
    try {
        await apiFetch('/api/logout/', { method: 'POST' });
    } catch (e) {
        console.error('Logout request error:', e);
    }
    clearTabSession();
    appState.currentUser = null;
    appState.activeClockUser = null;
    appState.employees = [];
    appState.notificationsRead = false;
    appState.lastNotifSignature = '';
    document.getElementById('user-dropdown').classList.remove('active');
    closeMobileSidebar();
    document.getElementById('login-overlay-page').classList.add('active');
    resetClockWidget();
    window.history.pushState({}, '', '/');
    showToast('Logged out successfully.', 'info');
}

function applyUserRoleUI() {
    const user = appState.currentUser;
    if (!user) return;

    const initials = (user.name || 'US')
        .trim()
        .split(/\s+/)
        .map(n => n[0] || '')
        .join('')
        .toUpperCase()
        .substring(0, 2) || 'US';

    const avatarFull = document.getElementById('current-user-avatar');
    if (avatarFull) avatarFull.innerText = initials;

    document.querySelectorAll('.avatar-small').forEach(av => {
        av.innerText = initials;
    });

    const uName = document.querySelector('.user-name');
    if (uName) uName.innerText = user.name;

    const uRole = document.querySelector('.user-role');
    if (uRole) {
        if (user.role === 'admin') {
            uRole.innerText = 'Super Admin';
        } else {
            const empObj = appState.employees.find(e => e.id == user.id);
            uRole.innerText = empObj ? empObj.role : 'Employee';
        }
    }

    const navEmp = document.getElementById('nav-employees');
    const navPay = document.getElementById('nav-payroll');
    const navProf = document.getElementById('nav-profile');
    const navCar = document.getElementById('nav-careers');

    const clockSel = document.querySelector('.employee-select-wrapper');
    const approvalConsole = document.querySelector('.approval-console-card');
    const attViewSel = document.querySelector('.employee-select-card-wrapper');
    const kpiGrid = document.querySelector('.kpi-grid');
    const deptChartWrapper = document.getElementById('dashboard-department-chart-wrapper');

    if (user.role === 'admin') {
        if (navEmp) navEmp.classList.remove('hidden');
        if (navPay) navPay.classList.remove('hidden');
        if (navCar) navCar.classList.remove('hidden');
        if (navProf) navProf.classList.add('hidden');

        if (clockSel) clockSel.classList.remove('hidden');
        if (approvalConsole) approvalConsole.classList.remove('hidden');
        if (attViewSel) attViewSel.classList.remove('hidden');
        if (kpiGrid) kpiGrid.classList.remove('hidden');
        if (deptChartWrapper) deptChartWrapper.classList.remove('hidden');

        populateEmployeeDropdowns();
    } else {
        if (navEmp) navEmp.classList.add('hidden');
        if (navPay) navPay.classList.add('hidden');
        if (navCar) navCar.classList.add('hidden');
        if (navProf) navProf.classList.remove('hidden');

        if (clockSel) clockSel.classList.add('hidden');
        if (approvalConsole) approvalConsole.classList.add('hidden');
        if (attViewSel) attViewSel.classList.add('hidden');
        if (kpiGrid) kpiGrid.classList.add('hidden');
        if (deptChartWrapper) deptChartWrapper.classList.add('hidden');

        appState.activeClockUser = appState.employees.find(e => e.id == user.id) || { id: user.id, employee_id: user.code, first_name: user.name };
        updateClockWidgetStatus();
    }

    document.querySelectorAll('.admin-only').forEach(el => {
        if (user.role === 'admin') {
            el.classList.remove('hidden');
        } else {
            el.classList.add('hidden');
        }
    });
}

// 2. THEME AND LAYOUT MANAGER
function selectTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('theme', theme);
    appState.theme = theme;

    document.querySelectorAll('.theme-card').forEach(card => {
        if (card.getAttribute('data-theme-val') === theme) {
            card.classList.add('active');
        } else {
            card.classList.remove('active');
        }
    });
}

function openPage(pageId, pushState = true) {
    const adminPages = ['dashboard', 'employees', 'payroll', 'careers', 'audit-logs'];
    if (appState.currentUser && appState.currentUser.role !== 'admin' && adminPages.includes(pageId) && pageId !== 'dashboard') {
        pageId = 'profile';
    }

    appState.activePage = pageId;

    const pagePaths = {
        'dashboard': '/dashboard/',
        'employees': '/employees/',
        'profile': '/profile/',
        'leave': '/leave-manager/',
        'attendance': '/attendance/',
        'payroll': '/payroll/',
        'careers': '/careers/',
        'audit-logs': '/audit-logs/',
        'settings': '/settings/'
    };

    if (pushState && pagePaths[pageId]) {
        window.history.pushState({ pageId: pageId }, '', pagePaths[pageId]);
    }

    document.querySelectorAll('.nav-item').forEach(item => {
        if (item.getAttribute('data-page') === pageId) {
            item.classList.add('active');
        } else {
            item.classList.remove('active');
        }
    });

    document.querySelectorAll('.app-page').forEach(page => {
        if (page.id === `${pageId}-page`) {
            page.classList.add('active');
        } else {
            page.classList.remove('active');
        }
    });

    closeMobileSidebar();

    const pageTitles = {
        'dashboard': { title: 'Dashboard', subtitle: "Welcome back, here's your organization overview." },
        'employees': { title: 'Employee Directory', subtitle: 'Manage organization employees, roles and compensations.' },
        'profile': { title: 'My Profile', subtitle: 'View your personal professional profile details.' },
        'leave': { title: 'Leave Management', subtitle: 'Submit, review, and approve employee leave requests.' },
        'attendance': { title: 'Attendance Tracker', subtitle: 'Monitor daily attendance logs and calendar sheets.' },
        'payroll': { title: 'Payroll Portal', subtitle: 'Calculate salaries, allowances, deductions and print payslips.' },
        'careers': { title: 'Careers Manager', subtitle: 'Post job openings, track experience requirements and active recruiting.' },
        'audit-logs': { title: 'System Log History', subtitle: 'Complete admin-only audit trail of all actions across the application.' },
        'settings': { title: 'Settings', subtitle: 'System-wide preferences, shift schedules, and theme config.' }
    };

    const header = pageTitles[pageId] || { title: 'Smart HR', subtitle: '' };
    document.getElementById('header-title').innerText = header.title;
    document.getElementById('header-subtitle').innerText = header.subtitle;

    if (pageId === 'dashboard') {
        refreshDashboard();
    } else if (pageId === 'employees') {
        renderEmployeeDirectory();
    } else if (pageId === 'profile') {
        renderMyProfilePage();
    } else if (pageId === 'leave') {
        loadLeaveManagement();
    } else if (pageId === 'attendance') {
        loadAttendanceTracking();
    } else if (pageId === 'payroll') {
        loadPayrollPortal();
    } else if (pageId === 'careers') {
        loadCareersManagement();
    } else if (pageId === 'audit-logs') {
        loadAuditLogs();
    } else if (pageId === 'settings') {
        fetchSettings();
    }

    if (window.lucide) lucide.createIcons();
}

function setupDropdown(btnId, menuId) {
    const btn = document.getElementById(btnId);
    const menu = document.getElementById(menuId);

    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        document.querySelectorAll('.dropdown-menu').forEach(m => {
            if (m.id !== menuId) m.classList.remove('active');
        });
        menu.classList.toggle('active');
    });

    document.addEventListener('click', (e) => {
        if (!menu.contains(e.target) && !btn.contains(e.target)) {
            menu.classList.remove('active');
        }
    });
}

function closeMobileSidebar() {
    const sidebar = document.querySelector('.sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (sidebar) sidebar.classList.remove('mobile-active');
    if (backdrop) backdrop.classList.remove('active');
}

function setupMobileSidebar() {
    const mobileToggle = document.getElementById('mobile-sidebar-toggle');
    const sidebar = document.querySelector('.sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');

    mobileToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = sidebar.classList.toggle('mobile-active');
        if (backdrop) backdrop.classList.toggle('active', isOpen);
    });

    if (backdrop) {
        backdrop.addEventListener('click', closeMobileSidebar);
    }

    document.addEventListener('click', (e) => {
        if (!sidebar.contains(e.target) && !mobileToggle.contains(e.target) && sidebar.classList.contains('mobile-active')) {
            closeMobileSidebar();
        }
    });
}

// 4. API FETCH UTILITIES
async function fetchDepartments() {
    try {
        const response = await apiFetch('/api/departments/');
        if (!response.ok) return;
        const data = await response.json();
        appState.departments = data;

        const selectEls = ['employee-dept-filter', 'form-dept-select', 'form-career-dept'];
        selectEls.forEach(elId => {
            const el = document.getElementById(elId);
            if (el) {
                while (el.options.length > 1) el.remove(1);
                appState.departments.forEach(d => {
                    const opt = document.createElement('option');
                    opt.value = d.id;
                    opt.textContent = d.name;
                    el.appendChild(opt);
                });
            }
        });
    } catch (e) {
        console.error('Failed to load departments:', e);
    }
}

async function fetchEmployees() {
    if (!appState.currentUser || appState.currentUser.role !== 'admin') return;
    try {
        const response = await apiFetch('/api/employees/');
        if (!response.ok) return;
        const data = await response.json();
        appState.employees = data;
        populateEmployeeDropdowns();
    } catch (e) {
        showToast('Failed to connect to Django API', 'danger');
        console.error('Failed to load employees:', e);
    }
}

async function fetchShifts() {
    try {
        const response = await apiFetch('/api/shifts/');
        if (!response.ok) return;
        const data = await response.json();
        if (data.status === 'success') {
            appState.shifts = data.shifts;
            populateShiftDropdowns();
        }
    } catch (err) {
        console.error('Error fetching shifts:', err);
    }
}

async function fetchSettings() {
    try {
        const response = await apiFetch('/api/settings/');
        if (!response.ok) return;
        const data = await response.json();
        appState.settings = data;

        const orgInput = document.getElementById('settings-org-name');
        const tzSelect = document.getElementById('settings-timezone');
        const shiftStart = document.getElementById('settings-work-start');
        const graceInput = document.getElementById('settings-late-grace');

        if (orgInput && data.org_name) orgInput.value = data.org_name;
        if (tzSelect && data.timezone) tzSelect.value = data.timezone;
        if (shiftStart && data.shift_start) shiftStart.value = data.shift_start;
        if (graceInput && data.grace_period !== undefined) graceInput.value = data.grace_period;
    } catch (err) {
        console.error('Failed to load settings:', err);
    }
}

async function saveSettings() {
    const payload = {
        org_name: document.getElementById('settings-org-name').value,
        timezone: document.getElementById('settings-timezone').value,
        shift_start: document.getElementById('settings-work-start').value,
        grace_period: parseInt(document.getElementById('settings-late-grace').value || '5', 10)
    };

    try {
        const response = await apiFetch('/api/settings/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        if (response.ok) {
            appState.settings = data;
            showToast(data.message || 'Settings saved!', 'success');
        } else {
            showToast(data.message || 'Failed to save settings.', 'danger');
        }
    } catch (e) {
        showToast('Failed to save settings.', 'danger');
    }
}

function populateShiftDropdowns() {
    const select = document.getElementById('form-emp-shift');
    if (!select) return;
    select.innerHTML = '<option value="">-- Choose Shift --</option>';
    appState.shifts.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.innerText = `${s.name} (${s.start_time} - ${s.end_time})`;
        select.appendChild(opt);
    });
}

function populateEmployeeDropdowns() {
    const dropdowns = ['clock-employee-select', 'leave-emp-select', 'attendance-view-emp-select', 'payroll-emp-select'];
    dropdowns.forEach(dropdownId => {
        const dropdown = document.getElementById(dropdownId);
        if (!dropdown) return;

        const currentValue = dropdown.value;
        dropdown.innerHTML = dropdown.options[0] ? dropdown.options[0].outerHTML : '<option value="">-- Choose Employee --</option>';

        appState.employees.forEach(emp => {
            const opt = document.createElement('option');
            opt.value = emp.id;
            opt.textContent = `${emp.first_name} ${emp.last_name} (${emp.employee_id})`;
            dropdown.appendChild(opt);
        });

        dropdown.value = currentValue;
    });
}

// 5. DASHBOARD UTILITIES & CHARTS
async function refreshDashboard() {
    if (!appState.currentUser) return;
    try {
        let url = '/api/stats/';
        if (appState.currentUser.role === 'employee') {
            url += `?employee_id=${appState.currentUser.id}`;
        }
        const response = await apiFetch(url);
        if (!response.ok) return;
        const data = await response.json();
        appState.stats = data;

        document.getElementById('kpi-total-employees').innerText = data.total_employees;
        document.getElementById('kpi-attendance-today').innerText = `${data.present_today} / ${data.active_employees}`;
        document.getElementById('kpi-leaves-today').innerText = data.leaves_today;
        document.getElementById('kpi-pending-leaves-desc').innerText = `${data.pending_leaves} pending request(s)`;
        document.getElementById('kpi-careers-open').innerText = data.open_positions;

        renderDashboardAttendanceLogs(data.attendance_logs);
        renderDepartmentDistributionChart(data.departments);
        renderActivityFeed(data.activities);
        renderNotifications(data.notifications);
    } catch (e) {
        console.error('Failed to refresh dashboard statistics:', e);
    }
}

function renderDepartmentDistributionChart(deptData) {
    const segmentsContainer = document.getElementById('donut-segments');
    const legendContainer = document.getElementById('donut-legend');

    segmentsContainer.innerHTML = '';
    legendContainer.innerHTML = '';

    const colors = ['#6366f1', '#a855f7', '#10b981', '#f59e0b', '#ef4444', '#06b6d4'];
    const total = (deptData || []).reduce((acc, d) => acc + d.count, 0);

    if (total === 0) {
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        circle.setAttribute('cx', 18);
        circle.setAttribute('cy', 18);
        circle.setAttribute('r', 15.915);
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', 'var(--border-color)');
        circle.setAttribute('stroke-width', 2.5);
        segmentsContainer.appendChild(circle);

        legendContainer.innerHTML = '<div class="legend-item"><span class="text-muted">No employees registered yet.</span></div>';
        return;
    }

    let accumulatedPercent = 0;

    deptData.forEach((dept, index) => {
        const percent = (dept.count / total) * 100;
        const color = colors[index % colors.length];
        const dashArray = `${percent} ${100 - percent}`;
        const dashOffset = 100 - accumulatedPercent;

        const path = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        path.setAttribute('cx', 18);
        path.setAttribute('cy', 18);
        path.setAttribute('r', 15.915);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', color);
        path.setAttribute('stroke-width', 3);
        path.setAttribute('stroke-dasharray', dashArray);
        path.setAttribute('stroke-dashoffset', dashOffset);
        path.setAttribute('class', 'donut-segment');

        const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        title.textContent = `${dept.name}: ${dept.count} employee(s) (${Math.round(percent)}%)`;
        path.appendChild(title);
        segmentsContainer.appendChild(path);

        const legItem = document.createElement('div');
        legItem.className = 'legend-item';
        legItem.innerHTML = `
            <span class="legend-color" style="background-color: ${color}"></span>
            <span><strong>${escapeHtml(dept.name)}</strong> (${dept.count})</span>
        `;
        legendContainer.appendChild(legItem);

        accumulatedPercent += percent;
    });
}

function renderActivityFeed(activities) {
    const list = document.getElementById('activity-feed-list');
    list.innerHTML = '';

    if (!activities || activities.length === 0) {
        list.innerHTML = '<li class="loading-state">No recent activities found.</li>';
        return;
    }

    activities.forEach(act => {
        const li = document.createElement('li');
        li.innerHTML = `
            <span class="time">${escapeHtml(act.time)}</span>
            <p>${escapeHtml(act.message)}</p>
        `;
        list.appendChild(li);
    });
}

// 6. CLOCK IN/OUT TRACKER LOGIC
function startCurrentTimeTicker() {
    setInterval(() => {
        const now = new Date();
        const timeStr = now.toLocaleTimeString('en-US', { hour12: false });
        const dateStr = now.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });

        const timeWidget = document.getElementById('widget-current-time');
        const dateWidget = document.getElementById('widget-current-date');

        if (timeWidget) timeWidget.innerText = timeStr;
        if (dateWidget) dateWidget.innerText = dateStr;

        updateElapsedClockTimer();
    }, 1000);
}

async function updateClockWidgetStatus() {
    if (!appState.activeClockUser) return;

    try {
        const response = await apiFetch(`/api/attendance/?employee_id=${appState.activeClockUser.id}`);
        if (!response.ok) return;
        const records = await response.json();

        const todayStr = getLocalDateStr();
        const userCode = appState.activeClockUser.employee_id;
        const todayRecord = records.find(r => (r.employee_code === userCode || r.employee_id == appState.activeClockUser.id) && r.date === todayStr);

        const banner = document.getElementById('clock-status-banner');
        const bannerText = document.getElementById('clock-status-text');
        const btnIn = document.getElementById('btn-clock-in');
        const btnOut = document.getElementById('btn-clock-out');
        const timerEl = document.getElementById('elapsed-timer');

        if (todayRecord) {
            banner.className = 'clock-status-banner online';
            bannerText.innerText = `Clocked In today at ${todayRecord.clock_in} (${todayRecord.status})`;

            if (todayRecord.clock_out && todayRecord.clock_out !== 'Active') {
                banner.className = 'clock-status-banner offline';
                bannerText.innerText = `Clocked Out at ${todayRecord.clock_out}`;
                btnIn.classList.add('hidden');
                btnOut.classList.add('hidden');
                timerEl.classList.add('hidden');
            } else {
                btnIn.classList.add('hidden');
                btnOut.classList.remove('hidden');
                timerEl.classList.remove('hidden');
                appState.activeClockUser.clock_in_time = todayRecord.clock_in;
            }
        } else {
            resetClockWidgetButtons();
        }
    } catch (e) {
        console.error('Failed to sync clock status:', e);
    }
}

function resetClockWidget() {
    resetClockWidgetButtons();
    const sel = document.getElementById('clock-employee-select');
    if (sel) sel.value = '';
}

function resetClockWidgetButtons() {
    const banner = document.getElementById('clock-status-banner');
    const bannerText = document.getElementById('clock-status-text');
    const btnIn = document.getElementById('btn-clock-in');
    const btnOut = document.getElementById('btn-clock-out');
    const timerEl = document.getElementById('elapsed-timer');

    banner.className = 'clock-status-banner offline';
    bannerText.innerText = 'Not Clocked In Today';
    btnIn.classList.remove('hidden');
    btnOut.classList.add('hidden');
    timerEl.classList.add('hidden');
}

function updateElapsedClockTimer() {
    if (!appState.activeClockUser || !appState.activeClockUser.clock_in_time || appState.activePage !== 'dashboard') return;

    const [h, m, s] = appState.activeClockUser.clock_in_time.split(':').map(Number);
    const checkin = new Date();
    checkin.setHours(h, m, s || 0, 0);

    const diff = new Date() - checkin;
    if (diff < 0) return;

    const hrs = Math.floor(diff / 3600000);
    const mins = Math.floor((diff % 3600000) / 60000);
    const secs = Math.floor((diff % 60000) / 1000);

    const pad = (num) => String(num).padStart(2, '0');
    document.getElementById('elapsed-time-val').innerText = `${pad(hrs)}h ${pad(mins)}m ${pad(secs)}s`;
}

async function clockInActiveUser() {
    if (!appState.activeClockUser) {
        showToast('Please select a simulation employee first!', 'warning');
        return;
    }

    try {
        const response = await apiFetch('/api/attendance/clock/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                employee_id: appState.activeClockUser.id,
                action: 'clock_in'
            })
        });
        const data = await response.json();

        if (response.ok) {
            showToast(`${appState.activeClockUser.first_name} clocked in successfully as ${data.attendance_status}!`, 'success');
            await updateClockWidgetStatus();
            await refreshDashboard();
        } else {
            showToast(data.message || 'Clock in failed.', 'danger');
        }
    } catch (e) {
        showToast('API connection error', 'danger');
    }
}

async function clockOutActiveUser() {
    if (!appState.activeClockUser) return;

    try {
        const response = await apiFetch('/api/attendance/clock/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                employee_id: appState.activeClockUser.id,
                action: 'clock_out'
            })
        });
        const data = await response.json();

        if (response.ok) {
            showToast(`${appState.activeClockUser.first_name} clocked out successfully!`, 'success');
            await updateClockWidgetStatus();
            await refreshDashboard();
        } else {
            showToast(data.message || 'Clock out failed.', 'danger');
        }
    } catch (e) {
        showToast('API connection error', 'danger');
    }
}

// 7. EMPLOYEE DIRECTORY RENDERING
let currentViewMode = 'grid';

function toggleEmployeeView(mode) {
    currentViewMode = mode;

    const btnGrid = document.getElementById('view-grid-btn');
    const btnList = document.getElementById('view-list-btn');
    const viewGrid = document.getElementById('employee-cards-grid');
    const viewList = document.getElementById('employee-list-table-container');

    if (mode === 'grid') {
        btnGrid.classList.add('active');
        btnList.classList.remove('active');
        viewGrid.classList.add('active');
        viewList.classList.remove('active');
    } else {
        btnGrid.classList.remove('active');
        btnList.classList.add('active');
        viewGrid.classList.remove('active');
        viewList.classList.add('active');
    }
}

function renderEmployeeDirectory(filteredList = null) {
    const list = filteredList || appState.employees;

    const gridContainer = document.getElementById('employee-cards-grid');
    gridContainer.innerHTML = '';

    const tableBody = document.getElementById('employee-table-body');
    tableBody.innerHTML = '';

    if (list.length === 0) {
        const emptyState = `<div style="grid-column: 1/-1; text-align: center; padding: 40px; color: var(--text-muted);">
            <i data-lucide="users" style="width:48px; height:48px; margin-bottom:12px;"></i>
            <p>No matching employees found matching the filters.</p>
        </div>`;
        gridContainer.innerHTML = emptyState;
        tableBody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted)">No matching records.</td></tr>';
        if (window.lucide) lucide.createIcons();
        return;
    }

    list.forEach(emp => {
        const initials = `${(emp.first_name || '')[0] || ''}${(emp.last_name || '')[0] || ''}`.toUpperCase();
        const statusClass = escapeHtml((emp.status || 'Active').toLowerCase().replace(/\s+/g, '-'));

        const card = document.createElement('div');
        card.className = 'emp-card';
        card.innerHTML = `
            <div class="emp-card-header">
                <span class="status-badge ${statusClass}">${escapeHtml(emp.status)}</span>
            </div>
            <div class="emp-card-avatar">${escapeHtml(initials)}</div>
            <h4 class="emp-card-name">${escapeHtml(emp.first_name)} ${escapeHtml(emp.last_name)}</h4>
            <p class="emp-card-role">${escapeHtml(emp.role)}</p>
            <div class="emp-card-dept">${escapeHtml(emp.department_name)}</div>

            <div class="emp-card-details">
                <div class="detail-item">
                    <span>ID Code</span>
                    <span>${escapeHtml(emp.employee_id)}</span>
                </div>
                <div class="detail-item">
                    <span>Joined</span>
                    <span>${escapeHtml((emp.date_joined || '').split('-')[0])}</span>
                </div>
            </div>

            <div style="display:flex; justify-content:center; gap:8px;">
                <button class="btn btn-secondary btn-small" onclick="viewEmployeeProfile(${emp.id})">
                    <i data-lucide="eye" style="width:14px; height:14px;"></i> Profile
                </button>
                <button class="btn btn-secondary btn-small" onclick="openEmployeeModal(true, ${emp.id})" title="Edit Info">
                    <i data-lucide="edit-3" style="width:14px; height:14px;"></i> Edit
                </button>
            </div>
        `;
        gridContainer.appendChild(card);

        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><strong>${escapeHtml(emp.employee_id)}</strong></td>
            <td>
                <div style="display:flex; align-items:center; gap:10px;">
                    <div class="avatar" style="width:30px; height:30px; font-size:0.75rem; box-shadow:none;">${escapeHtml(initials)}</div>
                    <div>
                        <div style="font-weight:600;">${escapeHtml(emp.first_name)} ${escapeHtml(emp.last_name)}</div>
                        <div style="font-size:0.75rem; color:var(--text-muted);">${escapeHtml(emp.email)}</div>
                    </div>
                </div>
            </td>
            <td>${escapeHtml(emp.department_name)}</td>
            <td>${escapeHtml(emp.role)}</td>
            <td>₹${parseFloat(emp.salary).toLocaleString()}</td>
            <td>${escapeHtml(emp.date_joined)}</td>
            <td><span class="status-badge ${statusClass}">${escapeHtml(emp.status)}</span></td>
            <td>
                <div style="display:flex; gap:6px;">
                    <button class="table-action-btn" onclick="viewEmployeeProfile(${emp.id})" title="View Details"><i data-lucide="eye"></i></button>
                    <button class="table-action-btn" onclick="openEmployeeModal(true, ${emp.id})" title="Edit Employee"><i data-lucide="edit-2"></i></button>
                    <button class="table-action-btn delete-action-btn" onclick="deleteEmployee(${emp.id})" title="Delete Employee"><i data-lucide="trash-2"></i></button>
                </div>
            </td>
        `;
        tableBody.appendChild(tr);
    });

    if (window.lucide) lucide.createIcons();
}

function filterEmployees() {
    const q = document.getElementById('employee-search-input').value.toLowerCase().trim();
    const dept = document.getElementById('employee-dept-filter').value;
    const status = document.getElementById('employee-status-filter').value;

    let list = appState.employees;

    if (q) {
        list = list.filter(emp => {
            const fname = (emp.first_name || '').toLowerCase();
            const lname = (emp.last_name || '').toLowerCase();
            const email = (emp.email || '').toLowerCase();
            const empCode = (emp.employee_id || '').toLowerCase();
            const role = (emp.role || '').toLowerCase();
            return fname.includes(q) || lname.includes(q) || email.includes(q) || empCode.includes(q) || role.includes(q);
        });
    }

    if (dept) {
        list = list.filter(emp => emp.department_id == dept);
    }

    if (status) {
        list = list.filter(emp => emp.status === status);
    }

    renderEmployeeDirectory(list);
}

// Add/Edit Modals
async function openEmployeeModal(isEdit = false, empId = null) {
    const modal = document.getElementById('employee-modal');
    const title = document.getElementById('employee-modal-title');
    const form = document.getElementById('employee-form');

    form.reset();
    document.getElementById('form-emp-id-db').value = '';

    if (isEdit && empId) {
        title.innerText = 'Edit Employee Profile';
        const emp = appState.employees.find(e => e.id == empId);
        if (!emp) {
            showToast('Employee record not found.', 'danger');
            return;
        }

        document.getElementById('form-emp-id-db').value = emp.id;
        document.getElementById('form-emp-code').value = emp.employee_id;
        document.getElementById('form-emp-code').disabled = true;
        document.getElementById('form-emp-status').value = emp.status;
        document.getElementById('form-first-name').value = emp.first_name;
        document.getElementById('form-last-name').value = emp.last_name;
        document.getElementById('form-email').value = emp.email;
        document.getElementById('form-phone').value = emp.phone;
        document.getElementById('form-dept-select').value = emp.department_id || '';
        document.getElementById('form-role').value = emp.role;
        document.getElementById('form-salary').value = emp.salary;
        document.getElementById('form-joined').value = emp.date_joined;
        document.getElementById('form-bio').value = emp.bio || '';
        document.getElementById('form-emp-password').value = '';
        document.getElementById('form-emp-shift').value = emp.shift_id || '';
    } else {
        title.innerText = 'Add New Employee';
        document.getElementById('form-emp-code').value = '';
        document.getElementById('form-emp-code').disabled = false;
        await fetchNextEmployeeId();
        document.getElementById('form-joined').value = getLocalDateStr();
        document.getElementById('form-emp-password').value = '';
        document.getElementById('form-emp-shift').value = '';
    }

    modal.classList.add('active');
}

function closeEmployeeModal() {
    document.getElementById('employee-modal').classList.remove('active');
}

async function saveEmployeeForm(e) {
    e.preventDefault();

    const dbId = document.getElementById('form-emp-id-db').value;
    const isEdit = dbId !== '';

    const payload = {
        employee_id: document.getElementById('form-emp-code').value.trim(),
        first_name: document.getElementById('form-first-name').value.trim(),
        last_name: document.getElementById('form-last-name').value.trim(),
        email: document.getElementById('form-email').value.trim(),
        phone: document.getElementById('form-phone').value.trim(),
        department_id: document.getElementById('form-dept-select').value,
        role: document.getElementById('form-role').value.trim(),
        salary: parseFloat(document.getElementById('form-salary').value),
        date_joined: document.getElementById('form-joined').value,
        status: document.getElementById('form-emp-status').value,
        bio: document.getElementById('form-bio').value.trim(),
        password: document.getElementById('form-emp-password').value.trim(),
        shift_id: document.getElementById('form-emp-shift').value
    };

    const url = isEdit ? `/api/employees/${dbId}/` : '/api/employees/';
    const method = isEdit ? 'PUT' : 'POST';

    try {
        const response = await apiFetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await response.json();

        if (response.ok) {
            showToast(isEdit ? 'Employee profile updated!' : 'New employee registered successfully!', 'success');
            closeEmployeeModal();
            await fetchEmployees();
            filterEmployees();
            await refreshDashboard();
        } else {
            showToast(data.message || 'Error occurred while saving.', 'danger');
        }
    } catch (err) {
        showToast('API Connection Error', 'danger');
    }
}

async function deleteEmployee(id) {
    const emp = appState.employees.find(e => e.id == id);
    const label = emp ? `${emp.first_name} ${emp.last_name}` : `ID ${id}`;
    if (!confirm(`Are you absolutely sure you want to delete employee ${label}?`)) return;

    try {
        const response = await apiFetch(`/api/employees/${id}/`, { method: 'DELETE' });
        if (response.ok) {
            showToast('Employee profile deleted.', 'success');
            await fetchEmployees();
            filterEmployees();
            await refreshDashboard();
        } else {
            const data = await response.json().catch(() => ({}));
            showToast(data.message || 'Failed to delete employee profile.', 'danger');
        }
    } catch (e) {
        showToast('Failed to delete employee profile.', 'danger');
    }
}

function openAdminProfileModal() {
    const user = appState.currentUser;
    if (!user) return;
    const body = document.getElementById('profile-modal-body');
    body.innerHTML = `
        <div class="profile-preview-header">
            <div class="profile-avatar-big">AD</div>
            <div class="profile-meta-main">
                <h3>${escapeHtml(user.name || 'HR Administrator')}</h3>
                <p class="text-muted" style="font-size:0.95rem; margin-top:2px;">Super Admin &bull; Human Resources</p>
                <span class="status-badge active">Active</span>
            </div>
        </div>
        <div class="profile-grid-details">
            <div class="profile-detail-field">
                <span>Account Role</span>
                <span>Super Administrator</span>
            </div>
            <div class="profile-detail-field">
                <span>Portal Email</span>
                <span>${escapeHtml(user.email || 'admin@hrms.com')}</span>
            </div>
        </div>
        <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:16px;">
            <button class="btn btn-secondary btn-small" onclick="document.getElementById('profile-modal').classList.remove('active'); openPage('settings');">
                Open Settings
            </button>
            <button class="btn btn-primary btn-small" onclick="document.getElementById('profile-modal').classList.remove('active'); openChangePasswordModal();">
                Change Password
            </button>
        </div>
    `;
    document.getElementById('profile-modal').classList.add('active');
}

async function viewEmployeeProfile(id) {
    try {
        const response = await apiFetch(`/api/employees/${id}/`);
        if (!response.ok) throw new Error('Failed to fetch profile detail');
        const emp = await response.json();

        const initials = `${(emp.first_name || '')[0] || ''}${(emp.last_name || '')[0] || ''}`.toUpperCase();
        const body = document.getElementById('profile-modal-body');
        const stats = emp.leave_stats || { pending: 0, paid_used: 0, sick_used: 0, parental_used: 0, unpaid_used: 0 };
        const statusClass = escapeHtml((emp.status || 'Active').toLowerCase().replace(/\s+/g, '-'));

        body.innerHTML = `
            <div class="profile-preview-header">
                <div class="profile-avatar-big">${escapeHtml(initials)}</div>
                <div class="profile-meta-main">
                    <h3>${escapeHtml(emp.first_name)} ${escapeHtml(emp.last_name)}</h3>
                    <p class="text-muted" style="font-size:0.95rem; margin-top:2px;">${escapeHtml(emp.role)} &bull; ${escapeHtml(emp.department_name)}</p>
                    <span class="status-badge ${statusClass}">${escapeHtml(emp.status)}</span>
                </div>
            </div>
            <div class="profile-grid-details">
                <div class="profile-detail-field">
                    <span>Employee Code</span>
                    <span>${escapeHtml(emp.employee_id)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Work Email</span>
                    <span>${escapeHtml(emp.email)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Contact Number</span>
                    <span>${escapeHtml(emp.phone) || 'Not Provided'}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Monthly Basic Salary</span>
                    <span>₹${parseFloat(emp.salary).toLocaleString()}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Date of Joining</span>
                    <span>${escapeHtml(emp.date_joined)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Role Tenure</span>
                    <span>${escapeHtml(calculateTenure(emp.date_joined))}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Work Shift</span>
                    <span>${escapeHtml(emp.shift_name)} (${escapeHtml(emp.shift_start)} - ${escapeHtml(emp.shift_end)})</span>
                </div>
            </div>

            <div class="profile-bio-box">
                <h4 style="font-family:var(--font-heading); margin-bottom:8px; font-size:0.9rem;">Professional Biography / Skills</h4>
                <p>${escapeHtml(emp.bio) || 'No professional bio added yet.'}</p>
            </div>

            <div class="profile-leave-stats-box" style="margin-top:20px; border-top:1px solid var(--border-color); padding-top:20px;">
                <h4 style="font-family:var(--font-heading); margin-bottom:12px; font-size:0.95rem;">Leave Balances & Usage</h4>
                <div class="profile-grid-details" style="grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px;">
                    <div class="profile-detail-field">
                        <span>Pending Requests</span>
                        <strong>${stats.pending} Request(s)</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Paid Leave Used</span>
                        <strong>${stats.paid_used} / 18 Days</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Sick Leave Used</span>
                        <strong>${stats.sick_used} / 10 Days</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Parental Leave Used</span>
                        <strong>${stats.parental_used} / 12 Days</strong>
                    </div>
                </div>
            </div>
        `;

        document.getElementById('profile-modal').classList.add('active');
    } catch (e) {
        showToast('Failed to load employee details.', 'danger');
    }
}

function calculateTenure(joinedDateStr) {
    const joined = parseLocalDate(joinedDateStr);
    if (!joined) return 'Unknown';
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const diff = now - joined;
    if (isNaN(diff) || diff < 0) return '0 Days';

    const days = Math.floor(diff / 86400000);
    if (days < 30) return `${days} Days`;

    const months = Math.floor(days / 30);
    if (months < 12) return `${months} Month(s)`;

    const yrs = Math.floor(months / 12);
    const remM = months % 12;
    return `${yrs} Year(s), ${remM} Month(s)`;
}

// 8. LEAVE MANAGEMENT TAB
async function loadLeaveManagement() {
    if (appState.currentUser && appState.currentUser.role === 'admin') {
        await fetchEmployees();
        populateEmployeeDropdowns();
    } else {
        await fetchMyEmployeeRecord();
    }

    const todayStr = getLocalDateStr();
    const leaveStartDate = document.getElementById('leave-start-date');
    const leaveEndDate = document.getElementById('leave-end-date');
    if (leaveStartDate) leaveStartDate.min = todayStr;
    if (leaveEndDate) leaveEndDate.min = todayStr;

    const leaveEmpSel = document.getElementById('leave-emp-select');
    if (appState.currentUser && appState.currentUser.role === 'employee') {
        leaveEmpSel.innerHTML = `<option value="${appState.currentUser.id}">${escapeHtml(appState.currentUser.name)} (${escapeHtml(appState.currentUser.code || '')})</option>`;
        leaveEmpSel.value = appState.currentUser.id;
        leaveEmpSel.disabled = true;
    } else if (leaveEmpSel) {
        leaveEmpSel.disabled = false;
    }

    const topRow = document.querySelector('.leave-top-row');
    const applyLeaveCard = document.querySelector('.apply-leave-card');
    if (appState.currentUser && appState.currentUser.role === 'admin') {
        if (applyLeaveCard) applyLeaveCard.classList.add('hidden');
        if (topRow) topRow.classList.add('hidden');
    } else {
        if (applyLeaveCard) applyLeaveCard.classList.remove('hidden');
        if (topRow) topRow.classList.remove('hidden');
    }

    const balanceCardsRow = document.getElementById('leave-balance-cards-row');
    if (balanceCardsRow) {
        balanceCardsRow.classList.remove('hidden');
        if (appState.currentUser && appState.currentUser.role === 'employee') {
            document.getElementById('leave-card-label-1').innerText = 'Paid Leave Available';
            document.getElementById('leave-card-label-2').innerText = 'Sick Leave Available';
            document.getElementById('leave-card-label-3').innerText = 'Parental Leave Available';
            document.getElementById('leave-card-icon-1').className = 'card-icon paid';
            document.getElementById('leave-card-icon-1').innerHTML = '<i data-lucide="umbrella"></i>';
            document.getElementById('leave-card-icon-2').className = 'card-icon sick';
            document.getElementById('leave-card-icon-2').innerHTML = '<i data-lucide="thermometer"></i>';
            document.getElementById('leave-card-icon-3').className = 'card-icon parental';
            document.getElementById('leave-card-icon-3').innerHTML = '<i data-lucide="baby"></i>';

            try {
                const res = await apiFetch(`/api/employees/${appState.currentUser.id}/`);
                if (res.ok) {
                    const empDetail = await res.json();
                    const stats = empDetail.leave_stats || { paid_used: 0, sick_used: 0, parental_used: 0 };
                    const paidRem = Math.max(0, 18 - stats.paid_used);
                    const sickRem = Math.max(0, 10 - stats.sick_used);
                    const parRem = Math.max(0, 12 - stats.parental_used);

                    document.getElementById('leave-balance-paid').innerText = `${paidRem} / 18 Days`;
                    document.getElementById('leave-balance-sick').innerText = `${sickRem} / 10 Days`;
                    document.getElementById('leave-balance-parental').innerText = `${parRem} / 12 Days`;

                    const p1 = document.getElementById('leave-progress-1');
                    const p2 = document.getElementById('leave-progress-2');
                    const p3 = document.getElementById('leave-progress-3');
                    if (p1) p1.style.width = `${(paidRem / 18) * 100}%`;
                    if (p2) p2.style.width = `${(sickRem / 10) * 100}%`;
                    if (p3) p3.style.width = `${(parRem / 12) * 100}%`;
                }
            } catch (err) {
                console.error('Failed to load personal leave stats', err);
            }
        } else {
            document.getElementById('leave-card-label-1').innerText = 'Pending Leave Requests';
            document.getElementById('leave-card-label-2').innerText = 'Employees On Leave Today';
            document.getElementById('leave-card-label-3').innerText = 'Active Workforce';
            document.getElementById('leave-card-icon-1').className = 'card-icon sick';
            document.getElementById('leave-card-icon-1').innerHTML = '<i data-lucide="clock"></i>';
            document.getElementById('leave-card-icon-2').className = 'card-icon parental';
            document.getElementById('leave-card-icon-2').innerHTML = '<i data-lucide="calendar-clock"></i>';
            document.getElementById('leave-card-icon-3').className = 'card-icon paid';
            document.getElementById('leave-card-icon-3').innerHTML = '<i data-lucide="users"></i>';

            try {
                const res = await apiFetch('/api/stats/');
                if (res.ok) {
                    const stats = await res.json();
                    document.getElementById('leave-balance-paid').innerText = `${stats.pending_leaves} Request(s)`;
                    document.getElementById('leave-balance-sick').innerText = `${stats.leaves_today} Employee(s)`;
                    document.getElementById('leave-balance-parental').innerText = `${stats.active_employees} Active`;

                    const p1 = document.getElementById('leave-progress-1');
                    const p2 = document.getElementById('leave-progress-2');
                    const p3 = document.getElementById('leave-progress-3');
                    if (p1) p1.style.width = `${Math.min(100, stats.pending_leaves * 25)}%`;
                    if (p2) p2.style.width = `${Math.min(100, (stats.leaves_today / (stats.total_employees || 1)) * 100)}%`;
                    if (p3) p3.style.width = `${Math.min(100, (stats.active_employees / (stats.total_employees || 1)) * 100)}%`;
                }
            } catch (err) {
                console.error('Failed to load admin leave stats', err);
            }
        }
    }

    try {
        let url = '/api/leave-requests/';
        if (appState.currentUser && appState.currentUser.role === 'employee') {
            url += `?employee_id=${appState.currentUser.id}`;
        }
        const response = await apiFetch(url);
        if (!response.ok) return;
        const data = await response.json();

        const container = document.getElementById('leave-history-container');
        container.innerHTML = '';

        const pendingLeavesCard = document.querySelector('.pending-leaves-card');
        const pendingList = document.getElementById('pending-leaves-list');
        if (appState.currentUser && appState.currentUser.role === 'employee' && pendingList) {
            if (pendingLeavesCard) pendingLeavesCard.classList.remove('hidden');
            const pendingData = data.filter(l => l.status === 'Pending');
            pendingList.innerHTML = '';

            if (pendingData.length === 0) {
                pendingList.innerHTML = '<div style="color:var(--text-muted); font-size:0.85rem; text-align:center; padding:10px 0;">No pending requests.</div>';
            } else {
                pendingData.forEach(l => {
                    const item = document.createElement('div');
                    item.className = 'pending-leave-item';
                    item.style.border = '1px solid var(--border-color)';
                    item.style.borderRadius = '8px';
                    item.style.padding = '12px';
                    item.style.marginBottom = '12px';
                    item.style.background = 'rgba(255,255,255,0.01)';
                    item.innerHTML = `
                        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                            <strong style="color:var(--primary-color);">${escapeHtml(l.leave_type)}</strong>
                            <span class="status-badge pending" style="padding: 2px 8px; font-size: 0.65rem;">Pending</span>
                        </div>
                        <div style="font-size:0.8rem; font-weight:500; margin-bottom:4px;">${escapeHtml(l.start_date)} to ${escapeHtml(l.end_date)}</div>
                        <div style="font-size:0.75rem; color:var(--text-muted); margin-bottom:8px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(l.reason)}">${calculateDaysBetween(l.start_date, l.end_date)} day(s) - "${escapeHtml(l.reason)}"</div>
                        <button class="btn btn-danger btn-small btn-full-width" onclick="withdrawLeaveRequest(${l.id})" style="padding:4px 8px; font-size:0.72rem; display:flex; align-items:center; justify-content:center; gap:4px;">
                            <i data-lucide="trash-2"></i> Withdraw Request
                        </button>
                    `;
                    pendingList.appendChild(item);
                });
            }
        } else if (pendingLeavesCard) {
            pendingLeavesCard.classList.add('hidden');
        }

        if (data.length === 0) {
            container.innerHTML = '<div style="text-align:center; color:var(--text-muted); padding:40px 0; font-size:0.95rem;">No leave applications submitted yet.</div>';
            if (window.lucide) lucide.createIcons();
            return;
        }

        data.forEach(l => {
            let actions = '';
            if (appState.currentUser && appState.currentUser.role === 'admin') {
                if (l.status === 'Pending') {
                    actions = `
                        <button class="btn btn-primary btn-small" onclick="handleLeaveAction(${l.id}, 'Approved')" style="padding:6px 12px; font-size:0.8rem;">Approve</button>
                        <button class="btn btn-danger btn-small" onclick="handleLeaveAction(${l.id}, 'Rejected')" style="padding:6px 12px; font-size:0.8rem;">Reject</button>
                    `;
                } else if (l.status === 'Approved') {
                    actions = `
                        <button class="btn btn-danger btn-small" onclick="handleLeaveAction(${l.id}, 'Rejected')" style="padding:6px 12px; font-size:0.8rem;">Revoke</button>
                    `;
                }
            }

            const item = document.createElement('div');
            item.className = 'history-leave-item';
            item.style.border = '1px solid var(--border-color)';
            item.style.borderRadius = '12px';
            item.style.padding = '20px';
            item.style.background = 'rgba(255,255,255,0.015)';
            item.style.boxShadow = '0 4px 12px rgba(0,0,0,0.05)';
            item.style.display = 'flex';
            item.style.flexDirection = 'column';
            item.style.gap = '12px';

            const actionsHtml = actions ? `<div style="display:flex; gap:8px;">${actions}</div>` : '';

            item.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap: wrap; gap: 8px;">
                    <div>
                        <div style="font-weight:700; font-size:1.05rem; color:var(--text-color);">${escapeHtml(l.employee_name)}</div>
                        <div style="font-size:0.8rem; color:var(--text-muted); font-weight:500;">ID: ${escapeHtml(l.employee_code)}</div>
                    </div>
                    <span class="status-badge ${escapeHtml((l.status || '').toLowerCase())}" style="padding: 6px 14px; border-radius: 20px; font-weight:600; font-size:0.75rem;">${escapeHtml(l.status)}</span>
                </div>

                <div style="display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; border-top: 1px solid var(--border-color); border-bottom: 1px solid var(--border-color); padding: 12px 0;">
                    <div>
                        <div style="font-size:0.75rem; color:var(--text-muted); text-transform:uppercase; font-weight:600; margin-bottom:4px;">Leave Type</div>
                        <strong style="color:var(--primary-color); font-size:0.95rem;">${escapeHtml(l.leave_type)}</strong>
                    </div>
                    <div>
                        <div style="font-size:0.75rem; color:var(--text-muted); text-transform:uppercase; font-weight:600; margin-bottom:4px;">Duration</div>
                        <div style="font-weight:600; font-size:0.95rem;">${escapeHtml(l.start_date)} to ${escapeHtml(l.end_date)}</div>
                        <div style="font-size:0.8rem; color:var(--text-muted); font-weight:500;">${calculateDaysBetween(l.start_date, l.end_date)} Day(s)</div>
                    </div>
                    <div style="grid-column: 1 / -1;">
                        <div style="font-size:0.75rem; color:var(--text-muted); text-transform:uppercase; font-weight:600; margin-bottom:4px;">Reason / Description</div>
                        <div style="font-size:0.9rem; color:var(--text-color); font-weight:400; font-style: italic;">"${escapeHtml(l.reason)}"</div>
                    </div>
                </div>

                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap: wrap; gap: 8px;">
                    <div style="font-size:0.75rem; color:var(--text-muted);">Applied on: <strong>${escapeHtml(l.applied_on)}</strong></div>
                    ${actionsHtml}
                </div>
            `;
            container.appendChild(item);
        });
        if (window.lucide) lucide.createIcons();
    } catch (e) {
        console.error('Failed to load leave history:', e);
    }
}

function calculateDaysBetween(d1, d2) {
    const start = parseLocalDate(d1);
    const end = parseLocalDate(d2);
    if (!start || !end) return 0;
    const diff = end - start;
    if (diff < 0) return 0;
    return Math.round(diff / 86400000) + 1;
}

async function submitLeaveForm(e) {
    e.preventDefault();

    const payload = {
        employee_id: document.getElementById('leave-emp-select').value,
        leave_type: document.getElementById('leave-type-select').value,
        start_date: document.getElementById('leave-start-date').value,
        end_date: document.getElementById('leave-end-date').value,
        reason: document.getElementById('leave-reason').value.trim()
    };

    if (!payload.start_date || !payload.end_date) {
        showToast('Start date and end date are required.', 'warning');
        return;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const startDate = parseLocalDate(payload.start_date);
    if (!startDate || startDate < today) {
        showToast('Cannot submit leave request for past dates.', 'warning');
        return;
    }

    const endDate = parseLocalDate(payload.end_date);
    if (!endDate || endDate < startDate) {
        showToast('End date cannot be before start date.', 'warning');
        return;
    }

    try {
        const response = await apiFetch('/api/leave-requests/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            showToast('Leave request submitted successfully!', 'success');
            document.getElementById('leave-application-form').reset();
            await loadLeaveManagement();
            await refreshDashboard();
        } else {
            const data = await response.json();
            showToast(data.message || 'Submission error', 'danger');
        }
    } catch (err) {
        showToast('API Connection Error', 'danger');
    }
}

async function handleLeaveAction(reqId, status) {
    try {
        const response = await apiFetch(`/api/leave-requests/${reqId}/action/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: status })
        });

        if (response.ok) {
            showToast(`Leave request ${status.toLowerCase()}!`, 'success');
            await loadLeaveManagement();
            await refreshDashboard();
            await fetchEmployees();
        } else {
            const data = await response.json().catch(() => ({}));
            showToast(data.message || 'Action failed.', 'danger');
        }
    } catch (e) {
        showToast('Action failed.', 'danger');
    }
}

async function withdrawLeaveRequest(reqId) {
    if (!confirm('Are you sure you want to withdraw this leave request?')) return;
    try {
        const response = await apiFetch(`/api/leave-requests/${reqId}/action/`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' }
        });

        if (response.ok) {
            showToast('Leave request withdrawn successfully.', 'success');
            await loadLeaveManagement();
            await refreshDashboard();
        } else {
            const data = await response.json();
            showToast(data.message || 'Withdrawal failed.', 'danger');
        }
    } catch (e) {
        showToast('Action failed.', 'danger');
    }
}

// 9. ATTENDANCE PAGE & CALENDAR
async function loadAttendanceTracking() {
    if (appState.currentUser && appState.currentUser.role === 'admin') {
        await fetchEmployees();
        populateEmployeeDropdowns();
    } else {
        await fetchMyEmployeeRecord();
    }

    if (appState.currentUser && appState.currentUser.role === 'employee') {
        renderAttendanceCalendar(appState.currentUser.id);
    } else {
        const select = document.getElementById('attendance-view-emp-select');
        if (!select.value && select.options.length > 1) {
            select.value = select.options[1].value;
        }
        if (select.value) {
            renderAttendanceCalendar(select.value);
        }
    }

    loadDailyOrganizationLog();
}

async function loadDailyOrganizationLog() {
    try {
        let url = '/api/attendance/';
        if (appState.currentUser && appState.currentUser.role === 'employee') {
            url += `?employee_id=${appState.currentUser.id}`;
        }
        const response = await apiFetch(url);
        if (!response.ok) return;
        const records = await response.json();

        const tbody = document.getElementById('attendance-logs-table-body');
        tbody.innerHTML = '';

        document.getElementById('current-log-date').innerText = getLocalDateStr();

        if (records.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted)">No attendance records found.</td></tr>';
            return;
        }

        records.forEach(r => {
            const statusClass = escapeHtml((r.status || '').toLowerCase().replace(/\s+/g, '-'));
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td><strong>${escapeHtml(r.employee_name)}</strong></td>
                <td>${escapeHtml(r.employee_code)}</td>
                <td>${escapeHtml(r.date)}</td>
                <td>${escapeHtml(r.clock_in)}</td>
                <td>${r.clock_out === 'Active' ? '<span class="pulse-ring" style="width:8px; height:8px; display:inline-block; border-radius:50%; background-color:var(--primary-color)"></span> Clocked In' : escapeHtml(r.clock_out)}</td>
                <td><span class="status-badge ${statusClass}">${escapeHtml(r.status)}</span></td>
            `;
            tbody.appendChild(tr);
        });
    } catch (e) {
        console.error('Failed to load organization log:', e);
    }
}

async function renderAttendanceCalendar(empId) {
    try {
        const response = await apiFetch(`/api/attendance/?employee_id=${encodeURIComponent(empId)}`);
        if (!response.ok) return;
        const empRecords = await response.json();

        const calendarGrid = document.getElementById('calendar-days-grid');
        calendarGrid.innerHTML = '';

        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth();

        const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
        document.getElementById('attendance-month-title').innerText = `${monthNames[month]} ${year}`;

        const firstDayIndex = new Date(year, month, 1).getDay();
        const totalDays = new Date(year, month + 1, 0).getDate();

        for (let i = 0; i < firstDayIndex; i++) {
            const emptyCell = document.createElement('div');
            emptyCell.className = 'calendar-day empty';
            calendarGrid.appendChild(emptyCell);
        }

        for (let day = 1; day <= totalDays; day++) {
            const cell = document.createElement('div');
            cell.className = 'calendar-day';

            const cellDateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const record = empRecords.find(r => r.date === cellDateStr);

            let statusDot = '';
            if (record) {
                const formattedStatus = escapeHtml(record.status.replace(/\s+/g, '-'));
                statusDot = `<span class="calendar-day-status-dot ${formattedStatus}" title="${escapeHtml(record.status)}: Clock In: ${escapeHtml(record.clock_in)}"></span>`;
            }

            cell.innerHTML = `
                ${statusDot}
                <span>${day}</span>
            `;
            calendarGrid.appendChild(cell);
        }
    } catch (e) {
        console.error('Failed to render attendance calendar:', e);
    }
}

// 10. PAYROLL PORTAL
async function loadPayrollPortal() {
    if (appState.currentUser && appState.currentUser.role === 'admin') {
        await fetchEmployees();
        populateEmployeeDropdowns();
    } else {
        await fetchMyEmployeeRecord();
    }

    const payEmpSel = document.getElementById('payroll-emp-select');
    if (appState.currentUser && appState.currentUser.role === 'employee') {
        payEmpSel.innerHTML = `<option value="${appState.currentUser.id}">${escapeHtml(appState.currentUser.name)} (${escapeHtml(appState.currentUser.code || '')})</option>`;
        payEmpSel.value = appState.currentUser.id;
        payEmpSel.disabled = true;
        populatePayrollMonthsForEmployee(appState.currentUser.id);
    } else {
        if (payEmpSel) {
            payEmpSel.disabled = false;
            payEmpSel.value = '';
        }
        const select = document.getElementById('payroll-month');
        if (select) select.innerHTML = '<option value="">-- Choose Employee First --</option>';
    }
}

function populatePayrollMonthsForEmployee(empId) {
    const select = document.getElementById('payroll-month');
    if (!select) return;
    select.innerHTML = '';

    if (!empId) {
        select.innerHTML = '<option value="">-- Choose Employee First --</option>';
        return;
    }

    const emp = appState.employees.find(e => e.id == empId);
    const joinDate = emp ? parseLocalDate(emp.date_joined) : null;
    if (!emp || !joinDate) {
        select.innerHTML = '<option value="">-- Choose Employee First --</option>';
        return;
    }

    const joinYear = joinDate.getFullYear();
    const joinMonth = joinDate.getMonth();

    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const today = new Date();

    let count = 0;
    for (let i = 0; i < 24; i++) {
        const date = new Date(today.getFullYear(), today.getMonth() - i, 1);
        const monthVal = date.getMonth();
        const yearVal = date.getFullYear();

        if (yearVal < joinYear || (yearVal === joinYear && monthVal < joinMonth)) {
            break;
        }

        const val = `${monthNames[monthVal]} ${yearVal}`;
        const opt = document.createElement('option');
        opt.value = val;
        opt.innerText = val;
        if (count === 0) opt.selected = true;
        select.appendChild(opt);
        count++;
    }

    if (count === 0) {
        const val = `${monthNames[joinMonth]} ${joinYear}`;
        select.innerHTML = `<option value="${escapeHtml(val)}">${escapeHtml(val)}</option>`;
    }
}

async function generatePayrollSlip(e) {
    e.preventDefault();

    const empId = document.getElementById('payroll-emp-select').value;
    if (!empId) return;

    const selectedMonth = document.getElementById('payroll-month').value;

    try {
        const response = await apiFetch(`/api/payroll/?employee_id=${encodeURIComponent(empId)}&month_year=${encodeURIComponent(selectedMonth)}`);
        const data = await response.json();

        if (response.ok) {
            document.getElementById('payslip-preview-empty').classList.add('hidden');
            const content = document.getElementById('payslip-content');
            content.classList.remove('hidden');

            const orgName = document.getElementById('settings-org-name').value || 'Smart HRMS';
            content.innerHTML = `
                <div class="payslip-org-name">${escapeHtml(orgName)}</div>
                <div style="text-align:center; font-size:0.8rem; color:var(--text-muted); margin-top:4px;">Official Earnings Statement</div>

                <div class="payslip-meta-row">
                    <div>
                        <div class="payslip-meta-item"><span>Employee Name:</span> <strong>${escapeHtml(data.employee_name)}</strong></div>
                        <div class="payslip-meta-item"><span>Designation / Role:</span> <span>${escapeHtml(data.role)}</span></div>
                        <div class="payslip-meta-item"><span>Department:</span> <span>${escapeHtml(data.department)}</span></div>
                    </div>
                    <div style="border-left: 1px solid var(--border-color); padding-left:16px;">
                        <div class="payslip-meta-item"><span>Employee ID:</span> <strong>${escapeHtml(data.employee_id)}</strong></div>
                        <div class="payslip-meta-item"><span>Pay Statement Month:</span> <span>${escapeHtml(data.month_year)}</span></div>
                        <div class="payslip-meta-item"><span>Bank Account:</span> <span>SBI ************</span></div>
                    </div>
                </div>

                <div class="payslip-details-grid">
                    <div>
                        <h4>Earnings & Allowances</h4>
                        <table class="payslip-table">
                            <tr><td>Basic Salary:</td><td>₹${data.basic_salary.toLocaleString()}</td></tr>
                            <tr><td>House Rent Allowance (12%):</td><td>₹${data.allowances.house_rent.toLocaleString()}</td></tr>
                            <tr><td>Medical Allowance (5%):</td><td>₹${data.allowances.medical.toLocaleString()}</td></tr>
                            <tr><td>Conveyance Allowance (8%):</td><td>₹${data.allowances.conveyance.toLocaleString()}</td></tr>
                            <tr style="border-top:1px solid var(--border-color); font-weight:600;">
                                <td>Gross Earnings (A):</td><td>₹${data.gross_earnings.toLocaleString()}</td></tr>
                        </table>
                    </div>
                    <div>
                        <h4>Deductions & Taxes</h4>
                        <table class="payslip-table">
                            <tr><td>Provident Fund (PF - 12%):</td><td>₹${data.deductions.provident_fund.toLocaleString()}</td></tr>
                            <tr><td>Professional Tax (flat):</td><td>₹${data.deductions.professional_tax.toLocaleString()}</td></tr>
                            <tr><td>Income Tax withholding:</td><td>₹${data.deductions.income_tax.toLocaleString()}</td></tr>
                            <tr style="border-top:1px solid var(--border-color); font-weight:600;">
                                <td>Total Deductions (B):</td><td>₹${data.total_deductions.toLocaleString()}</td></tr>
                        </table>
                    </div>
                </div>

                <div class="payslip-footer-row">
                    <div>
                        <div style="font-size:0.75rem; color:var(--text-muted); text-transform:uppercase;">Net Salary Disbursed (A - B)</div>
                        <div class="payslip-net-amount">₹${data.net_pay.toLocaleString()}</div>
                    </div>
                    <div style="text-align:right; font-size:0.75rem; color:var(--text-muted);">
                        <span>Status: <strong>Deposited</strong></span>
                        <div style="margin-top:4px;">Signature: <em>Authorized HR Office</em></div>
                    </div>
                </div>
            `;

            document.querySelector('.selection-card').classList.add('hidden');
            document.querySelector('.payroll-body-layout').style.gridTemplateColumns = '1fr';
            document.getElementById('btn-payroll-back').classList.remove('hidden');

            showToast(`Payslip generated for ${data.employee_name}!`, 'success');
        } else {
            showToast(data.message || 'Error generating payslip', 'danger');
        }
    } catch (e) {
        showToast('Error generating payslip', 'danger');
    }
}

function resetPayrollView() {
    document.querySelector('.selection-card').classList.remove('hidden');
    document.querySelector('.payroll-body-layout').style.gridTemplateColumns = '';
    document.getElementById('btn-payroll-back').classList.add('hidden');

    document.getElementById('payslip-content').classList.add('hidden');
    document.getElementById('payslip-preview-empty').classList.remove('hidden');
    document.getElementById('payroll-generation-form').reset();

    if (appState.currentUser && appState.currentUser.role === 'employee') {
        const payEmpSel = document.getElementById('payroll-emp-select');
        payEmpSel.value = appState.currentUser.id;
        populatePayrollMonthsForEmployee(appState.currentUser.id);
    }
}

// Render regular employee profile page tab
async function renderMyProfilePage() {
    const user = appState.currentUser;
    if (!user || user.role !== 'employee') return;

    try {
        const response = await apiFetch(`/api/employees/${user.id}/`);
        if (!response.ok) {
            showToast('Failed to load profile details.', 'danger');
            return;
        }
        const emp = await response.json();

        const container = document.getElementById('my-profile-page-content');
        if (!container) return;

        const initials = `${(emp.first_name || '')[0] || ''}${(emp.last_name || '')[0] || ''}`.toUpperCase();
        const stats = emp.leave_stats || { pending: 0, paid_used: 0, sick_used: 0, parental_used: 0 };
        const statusClass = escapeHtml((emp.status || 'Active').toLowerCase().replace(/\s+/g, '-'));

        container.innerHTML = `
            <div class="profile-preview-header">
                <div class="profile-avatar-big">${escapeHtml(initials)}</div>
                <div class="profile-meta-main">
                    <h3>${escapeHtml(emp.first_name)} ${escapeHtml(emp.last_name)}</h3>
                    <p class="text-muted" style="font-size:0.95rem; margin-top:2px;">${escapeHtml(emp.role)} &bull; ${escapeHtml(emp.department_name)}</p>
                    <span class="status-badge ${statusClass}">${escapeHtml(emp.status)}</span>
                </div>
            </div>
            <div class="profile-grid-details">
                <div class="profile-detail-field">
                    <span>Employee Code</span>
                    <span>${escapeHtml(emp.employee_id)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Work Email</span>
                    <span>${escapeHtml(emp.email)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Contact Number</span>
                    <span>${escapeHtml(emp.phone) || 'Not Provided'}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Monthly Basic Salary</span>
                    <span>₹${parseFloat(emp.salary).toLocaleString()}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Date of Joining</span>
                    <span>${escapeHtml(emp.date_joined)}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Role Tenure</span>
                    <span>${escapeHtml(calculateTenure(emp.date_joined))}</span>
                </div>
                <div class="profile-detail-field">
                    <span>Work Shift</span>
                    <span>${escapeHtml(emp.shift_name)} (${escapeHtml(emp.shift_start)} - ${escapeHtml(emp.shift_end)})</span>
                </div>
            </div>
            <div class="profile-bio-box">
                <h4 style="font-family:var(--font-heading); margin-bottom:8px; font-size:0.9rem;">Professional Biography / Skills</h4>
                <p>${escapeHtml(emp.bio) || 'No professional bio added yet.'}</p>
            </div>
            <div class="profile-leave-stats-box" style="margin-top:20px; border-top:1px solid var(--border-color); padding-top:20px;">
                <h4 style="font-family:var(--font-heading); margin-bottom:12px; font-size:0.95rem;">Leave Balances & Usage</h4>
                <div class="profile-grid-details" style="grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px;">
                    <div class="profile-detail-field">
                        <span>Pending Requests</span>
                        <strong>${stats.pending} Request(s)</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Paid Leave Used</span>
                        <strong>${stats.paid_used} / 18 Days</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Sick Leave Used</span>
                        <strong>${stats.sick_used} / 10 Days</strong>
                    </div>
                    <div class="profile-detail-field">
                        <span>Parental Leave Used</span>
                        <strong>${stats.parental_used} / 12 Days</strong>
                    </div>
                </div>
            </div>
        `;
    } catch (e) {
        console.error('Failed to load profile details:', e);
    }
}

async function fetchNextEmployeeId() {
    try {
        const response = await apiFetch('/api/employees/next-id/');
        if (!response.ok) return;
        const data = await response.json();
        const input = document.getElementById('form-emp-code');
        if (input) {
            input.value = data.next_id;
        }
    } catch (e) {
        console.error('Failed to fetch next employee ID:', e);
    }
}

// Render dynamic notifications safely
function renderNotifications(notifications) {
    const listContainer = document.querySelector('#notification-dropdown .dropdown-content');
    const badge = document.querySelector('.notification-badge');

    if (!listContainer) return;
    listContainer.innerHTML = '';

    if (!notifications || notifications.length === 0) {
        listContainer.innerHTML = '<div class="dropdown-empty-state" style="padding:16px; text-align:center; color:var(--text-muted); font-size:0.8rem;">No new notifications.</div>';
        if (badge) {
            badge.innerText = '0';
            badge.classList.add('hidden');
        }
        return;
    }

    const signature = notifications.map(n => `${n.type}:${n.id}:${n.status}`).join('|');
    if (signature !== appState.lastNotifSignature) {
        appState.lastNotifSignature = signature;
        appState.notificationsRead = false;
    }

    if (badge) {
        badge.innerText = notifications.length;
        if (appState.notificationsRead) {
            badge.classList.add('hidden');
        } else {
            badge.classList.remove('hidden');
        }
    }

    notifications.forEach(n => {
        const item = document.createElement('div');
        item.className = appState.notificationsRead ? 'notification-item' : 'notification-item unread';

        let iconHtml = '<i data-lucide="bell"></i>';
        let messageHtml = '';
        if (n.type === 'leave') {
            iconHtml = '<i data-lucide="calendar"></i>';
            if (appState.currentUser && appState.currentUser.role === 'employee') {
                messageHtml = `Your leave request for ${escapeHtml(n.leave_type)} was <strong>${escapeHtml(n.status)}</strong>.`;
            } else {
                messageHtml = `New leave request from <strong>${escapeHtml(n.employee_name)}</strong>.`;
            }
        } else if (n.type === 'attendance') {
            iconHtml = '<i data-lucide="clock"></i>';
            messageHtml = `<strong>${escapeHtml(n.employee_name)}</strong> clocked in ${escapeHtml(n.status || 'Late')} today.`;
        } else {
            messageHtml = escapeHtml(n.message || 'System update.');
        }

        item.innerHTML = `
            <div class="notif-icon ${escapeHtml(n.type === 'attendance' ? 'att' : (n.type || 'info'))}">${iconHtml}</div>
            <div class="notif-body">
                <p>${messageHtml}</p>
                <span>${escapeHtml(n.time)}</span>
            </div>
        `;
        listContainer.appendChild(item);
    });

    if (window.lucide) lucide.createIcons();
}

function renderDashboardAttendanceLogs(logs) {
    const tbody = document.getElementById('dashboard-attendance-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!logs || logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:var(--text-muted)">No check-in logs found.</td></tr>';
        return;
    }

    logs.forEach(l => {
        const tr = document.createElement('tr');
        const statusClass = escapeHtml((l.status || '').toLowerCase().replace(/\s+/g, '-'));
        let clockOutText = escapeHtml(l.clock_out);
        if (l.clock_out === 'Active') {
            clockOutText = '<span class="pulse-ring" style="width:8px; height:8px; display:inline-block; border-radius:50%; background-color:var(--primary-color)"></span> Clocked In';
        }

        tr.innerHTML = `
            <td>
                <div style="font-weight:600;">${escapeHtml(l.employee_name)}</div>
                <div style="font-size:0.72rem; color:var(--text-muted)">${escapeHtml(l.employee_code)}</div>
            </td>
            <td>${escapeHtml(l.date)}</td>
            <td><strong>${escapeHtml(l.clock_in)}</strong></td>
            <td><strong>${clockOutText}</strong></td>
            <td>${escapeHtml(l.duration)}</td>
            <td><span class="status-badge ${statusClass}">${escapeHtml(l.status)}</span></td>
        `;
        tbody.appendChild(tr);
    });
}

// --- CAREERS MANAGER MODULE ---
async function loadCareersManagement() {
    try {
        const response = await apiFetch('/api/careers/');
        if (!response.ok) return;
        const data = await response.json();
        appState.careers = data;

        const deptSelect = document.getElementById('form-career-dept');
        if (deptSelect && deptSelect.options.length <= 1) {
            deptSelect.innerHTML = '<option value="">-- Choose Department --</option>';
            appState.departments.forEach(d => {
                const opt = document.createElement('option');
                opt.value = d.id;
                opt.innerText = d.name;
                deptSelect.appendChild(opt);
            });
        }

        renderCareersTable(data);
    } catch (e) {
        showToast('Failed to load careers registry.', 'danger');
    }
}

function renderCareersTable(careers) {
    const tbody = document.getElementById('careers-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!careers || careers.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color:var(--text-muted)">No recruitment postings active.</td></tr>';
        return;
    }

    careers.forEach(c => {
        const statusClass = escapeHtml((c.status || '').toLowerCase());
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><strong>${escapeHtml(c.title)}</strong></td>
            <td>${escapeHtml(c.department_name)}</td>
            <td>${escapeHtml(c.experience)}</td>
            <td><span class="status-badge ${statusClass}">${escapeHtml(c.status)}</span></td>
            <td>
                <button class="table-action-btn" onclick="openCareerModal(true, ${c.id})" title="Edit Opening"><i data-lucide="edit-3"></i></button>
                <button class="table-action-btn delete-action-btn" onclick="deleteCareer(${c.id})" title="Delete Posting"><i data-lucide="trash-2"></i></button>
            </td>
        `;
        tbody.appendChild(tr);
    });
    if (window.lucide) lucide.createIcons();
}

function openCareerModal(isEdit, careerId) {
    const modal = document.getElementById('career-modal');
    if (!modal) return;

    const title = document.getElementById('career-modal-title');
    const form = document.getElementById('career-form');
    form.reset();
    document.getElementById('form-career-id-db').value = '';

    if (isEdit && careerId) {
        title.innerText = 'Modify Job Opening';
        const job = appState.careers.find(c => c.id == careerId);
        if (job) {
            document.getElementById('form-career-id-db').value = job.id;
            document.getElementById('form-career-title').value = job.title;
            document.getElementById('form-career-dept').value = job.department_id || '';
            document.getElementById('form-career-exp').value = job.experience;
            document.getElementById('form-career-status').value = job.status;
        }
    } else {
        title.innerText = 'Add Job Opening';
    }

    modal.classList.add('active');
}

function closeCareerModal() {
    const modal = document.getElementById('career-modal');
    if (modal) modal.classList.remove('active');
}

async function saveCareerForm(e) {
    e.preventDefault();
    const dbId = document.getElementById('form-career-id-db').value;
    const isEdit = dbId !== '';

    const payload = {
        title: document.getElementById('form-career-title').value.trim(),
        department_id: document.getElementById('form-career-dept').value,
        experience: document.getElementById('form-career-exp').value.trim(),
        status: document.getElementById('form-career-status').value
    };

    const url = isEdit ? `/api/careers/${dbId}/` : '/api/careers/';
    const method = isEdit ? 'PUT' : 'POST';

    try {
        const response = await apiFetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await response.json();

        if (response.ok) {
            showToast(isEdit ? 'Position updated successfully!' : 'New job position posted successfully!', 'success');
            closeCareerModal();
            await loadCareersManagement();
            await refreshDashboard();
        } else {
            showToast(data.message || 'Error saving recruitment opening.', 'danger');
        }
    } catch (err) {
        showToast('Connection error to recruitment API.', 'danger');
    }
}

async function deleteCareer(id) {
    if (!confirm('Are you sure you want to delete this job opening?')) return;

    try {
        const response = await apiFetch(`/api/careers/${id}/`, { method: 'DELETE' });
        if (response.ok) {
            showToast('Job opening removed.', 'success');
            await loadCareersManagement();
            await refreshDashboard();
        } else {
            const data = await response.json().catch(() => ({}));
            showToast(data.message || 'Failed to delete job opening.', 'danger');
        }
    } catch (e) {
        showToast('Failed to delete job opening.', 'danger');
    }
}

// --- PASSWORD MANAGEMENT MODULE ---
function openChangePasswordModal() {
    const modal = document.getElementById('change-password-modal');
    if (modal) {
        document.getElementById('change-password-form').reset();
        modal.classList.add('active');
    }
}

function closeChangePasswordModal() {
    const modal = document.getElementById('change-password-modal');
    if (modal) modal.classList.remove('active');
}

async function submitChangePasswordForm(e) {
    e.preventDefault();

    const oldPassword = document.getElementById('change-pwd-old').value;
    const newPassword = document.getElementById('change-pwd-new').value;
    const confirmPassword = document.getElementById('change-pwd-confirm').value;

    if (newPassword.length < 4) {
        showToast('New password must be at least 4 characters long.', 'warning');
        return;
    }

    if (newPassword !== confirmPassword) {
        showToast('Confirm password does not match.', 'warning');
        return;
    }

    const user = appState.currentUser;
    if (!user) return;
    const targetId = (user.id !== undefined && user.id !== null) ? user.id : 0;

    try {
        const response = await apiFetch(`/api/employees/${targetId}/change-password/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                old_password: oldPassword,
                new_password: newPassword
            })
        });
        const data = await response.json();

        if (response.ok) {
            if (data.token) {
                setTabSession(appState.currentUser, data.token);
            }
            showToast('Password changed successfully!', 'success');
            closeChangePasswordModal();
        } else {
            showToast(data.message || 'Error updating password.', 'danger');
        }
    } catch (err) {
        showToast('API Connection Error', 'danger');
    }
}

// --- ADMIN SYSTEM LOG HISTORY MODULE ---
async function loadAuditLogs() {
    if (!appState.currentUser || appState.currentUser.role !== 'admin') return;

    const q = (document.getElementById('audit-search-input')?.value || '').trim();
    const module = document.getElementById('audit-module-filter')?.value || '';
    const status = document.getElementById('audit-status-filter')?.value || '';

    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (module) params.set('module', module);
    if (status) params.set('status', status);

    const tbody = document.getElementById('audit-logs-table-body');
    const countEl = document.getElementById('audit-logs-count');

    try {
        const response = await apiFetch(`/api/audit-logs/?${params.toString()}`);
        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            const errMsg = errData.message || `Failed to load log history (HTTP ${response.status}).`;
            if (tbody) tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:var(--danger-color)">${escapeHtml(errMsg)}</td></tr>`;
            return;
        }
        const data = await response.json();
        const logs = data.logs || [];
        if (countEl) countEl.innerText = `${logs.length} event(s)`;
        renderAuditLogsTable(logs);
    } catch (e) {
        if (tbody) tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--danger-color)">Connection error loading logs.</td></tr>';
    }
}

function renderAuditLogsTable(logs) {
    const tbody = document.getElementById('audit-logs-table-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!logs || logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--text-muted)">No activity logs match your filters.</td></tr>';
        return;
    }

    logs.forEach(log => {
        const statusClass = (log.status || '').toLowerCase() === 'failed' ? 'failed' : 'success';
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="white-space:nowrap; font-size:0.8rem; color:var(--text-muted);">${escapeHtml(log.timestamp)}</td>
            <td>
                <div style="font-weight:600;">${escapeHtml(log.actor_name)}</div>
                <div style="font-size:0.72rem; color:var(--text-muted); text-transform:uppercase;">${escapeHtml(log.actor_role)}</div>
            </td>
            <td><span class="audit-module-tag">${escapeHtml(log.module)}</span></td>
            <td><code class="audit-action-code">${escapeHtml(log.action)}</code></td>
            <td>${escapeHtml(log.target || '-')}</td>
            <td style="max-width:280px;">${escapeHtml(log.details || '-')}</td>
            <td style="font-size:0.78rem; color:var(--text-muted);">${escapeHtml(log.ip_address || '-')}</td>
            <td><span class="status-badge ${statusClass}">${escapeHtml(log.status)}</span></td>
        `;
        tbody.appendChild(tr);
    });
}
