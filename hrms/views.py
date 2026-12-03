import hashlib
import json
import re
from datetime import datetime, date, timedelta
from zoneinfo import ZoneInfo

from django.conf import settings
from django.core import signing
from django.core.mail import send_mail
from django.db import IntegrityError
from django.db.models import Q
from django.http import JsonResponse
from django.shortcuts import render
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.views.decorators.csrf import csrf_exempt, ensure_csrf_cookie

from .models import Attendance, AuditLog, Career, Department, Employee, LeaveRequest, Shift, SystemConfig

LEAVE_ANNUAL_LIMITS = {
    'Paid Leave': 18,
    'Sick Leave': 10,
    'Parental Leave': 12,
}


def method_not_allowed():
    return JsonResponse({'status': 'error', 'message': 'Method not allowed.'}, status=405)


def parse_json_body(request):
    try:
        return json.loads(request.body or '{}'), None
    except (json.JSONDecodeError, TypeError, ValueError):
        return None, JsonResponse({'status': 'error', 'message': 'Invalid JSON payload.'}, status=400)


def parse_int(value, field_name):
    try:
        return int(value), None
    except (TypeError, ValueError):
        return None, JsonResponse({'status': 'error', 'message': f'Invalid {field_name}.'}, status=400)


TAB_TOKEN_SALT = 'hrms-tab-session'
TAB_TOKEN_MAX_AGE = 60 * 60 * 24


def _password_fingerprint(raw_val):
    return hashlib.sha256((raw_val or '').encode('utf-8')).hexdigest()[:12]


def issue_tab_token(user_payload, pw_fingerprint):
    payload = {**user_payload, 'pv': pw_fingerprint}
    return signing.dumps(payload, salt=TAB_TOKEN_SALT)


def verify_tab_token(token):
    try:
        data = signing.loads(token, salt=TAB_TOKEN_SALT, max_age=TAB_TOKEN_MAX_AGE)
    except (signing.BadSignature, signing.SignatureExpired, TypeError):
        return None

    role = data.get('role')
    if role == 'admin':
        cfg = SystemConfig.get_solo()
        if data.get('pv') != _password_fingerprint(cfg.admin_password):
            return None
        return {
            'role': 'admin',
            'id': 0,
            'name': 'HR Admin',
            'email': cfg.admin_email,
        }

    if role == 'employee':
        emp = Employee.objects.filter(id=data.get('id')).first()
        if not emp or emp.status == 'Remove Employee':
            return None
        if data.get('pv') != _password_fingerprint(emp.password):
            return None
        return {
            'role': 'employee',
            'id': emp.id,
            'name': f"{emp.first_name} {emp.last_name}",
            'email': emp.email,
            'code': emp.employee_id,
        }

    return None


def get_session_user(request):
    tab_token = (request.headers.get('X-HRMS-Token') or '').strip()
    if tab_token:
        return verify_tab_token(tab_token)
    if request.headers.get('X-Tab-Auth') == '1':
        return None
    return request.session.get('hrms_user')


def require_auth(request, admin_only=False):
    user = get_session_user(request)
    if not user:
        return None, JsonResponse({'status': 'error', 'message': 'Authentication required.'}, status=401)
    if admin_only and user.get('role') != 'admin':
        return None, JsonResponse({'status': 'error', 'message': 'Administrator permission required.'}, status=403)
    return user, None


def get_configured_now():
    cfg = SystemConfig.get_solo()
    tz_name = cfg.timezone or settings.TIME_ZONE or 'Asia/Kolkata'
    if tz_name == 'IST':
        tz_name = 'Asia/Kolkata'
    try:
        tz = ZoneInfo(tz_name)
    except Exception:
        tz = timezone.get_current_timezone()
    return timezone.localtime(timezone.now(), tz), cfg


def _get_client_ip(request):
    xff = request.META.get('HTTP_X_FORWARDED_FOR')
    if xff:
        return xff.split(',')[0].strip()[:45]
    return (request.META.get('REMOTE_ADDR') or '')[:45]


def record_audit_log(request, action, module, target='', details='', status='Success', actor=None):
    try:
        user = actor if actor is not None else get_session_user(request)
        if user:
            actor_name = user.get('name') or user.get('email') or 'User'
            if user.get('code'):
                actor_name = f"{actor_name} ({user['code']})"
            actor_role = user.get('role', 'user')
            actor_email = user.get('email', '')
        else:
            actor_name = 'Anonymous'
            actor_role = 'guest'
            actor_email = ''

        AuditLog.objects.create(
            actor_name=str(actor_name)[:150],
            actor_role=str(actor_role)[:20],
            actor_email=str(actor_email)[:254],
            action=str(action)[:60],
            module=str(module)[:40],
            target=str(target)[:150],
            details=str(details),
            ip_address=_get_client_ip(request),
            status=str(status)[:20],
        )
    except Exception:
        # Never block primary action if audit logging encounters an unexpected DB issue
        pass


# Helper to serialize decimal fields to float (never exposing password)
def serialize_employee(emp):
    if isinstance(emp.date_joined, str):
        date_str = emp.date_joined
    elif isinstance(emp.date_joined, (date, datetime)):
        date_str = emp.date_joined.strftime('%Y-%m-%d')
    else:
        date_str = str(emp.date_joined)

    return {
        'id': emp.id,
        'employee_id': emp.employee_id,
        'first_name': emp.first_name,
        'last_name': emp.last_name,
        'email': emp.email,
        'phone': emp.phone or '',
        'department_id': emp.department.id if emp.department else None,
        'department_name': emp.department.name if emp.department else 'Unassigned',
        'role': emp.role,
        'salary': float(emp.salary),
        'date_joined': date_str,
        'status': emp.status,
        'bio': emp.bio or '',
        'shift_id': emp.shift.id if emp.shift else None,
        'shift_name': emp.shift.name if emp.shift else 'Default Shift',
        'shift_start': emp.shift.start_time.strftime('%H:%M') if emp.shift else '09:00',
        'shift_end': emp.shift.end_time.strftime('%H:%M') if emp.shift else '18:00',
        'shift_grace': emp.shift.grace_period if emp.shift else 5,
    }


@never_cache
@ensure_csrf_cookie
def index_view(request):
    return render(request, 'index.html')


def login_api(request):
    if request.method != 'POST':
        return method_not_allowed()

    data, err = parse_json_body(request)
    if err:
        return err

    email = (data.get('email') or '').strip().lower()
    password = (data.get('password') or '').strip()
    if not email or not password:
        return JsonResponse({'status': 'error', 'message': 'Email and password are required.'}, status=400)

    is_tab_auth = request.headers.get('X-Tab-Auth') == '1'
    cfg = SystemConfig.get_solo()
    if email == cfg.admin_email.lower() and cfg.check_admin_password(password):
        user_payload = {
            'role': 'admin',
            'id': 0,
            'name': 'HR Admin',
            'email': cfg.admin_email,
        }
        if not is_tab_auth:
            request.session.cycle_key()
            request.session['hrms_user'] = user_payload
        token = issue_tab_token(user_payload, _password_fingerprint(cfg.admin_password))
        record_audit_log(request, 'LOGIN', 'Auth', target=cfg.admin_email, details='Admin logged into portal.', actor=user_payload)
        return JsonResponse({'status': 'success', 'token': token, **user_payload})

    emp = Employee.objects.filter(email__iexact=email).first()
    if emp and emp.check_password(password):
        if emp.status == 'Remove Employee':
            record_audit_log(
                request,
                'LOGIN_FAILED',
                'Auth',
                target=emp.email,
                details='Deactivated account attempted login.',
                status='Failed',
                actor={'name': f'{emp.first_name} {emp.last_name}', 'code': emp.employee_id, 'role': 'employee', 'email': emp.email},
            )
            return JsonResponse({'status': 'error', 'message': 'This account has been deactivated.'}, status=403)
        user_payload = {
            'role': 'employee',
            'id': emp.id,
            'name': f"{emp.first_name} {emp.last_name}",
            'email': emp.email,
            'code': emp.employee_id,
        }
        if not is_tab_auth:
            request.session.cycle_key()
            request.session['hrms_user'] = user_payload
        token = issue_tab_token(user_payload, _password_fingerprint(emp.password))
        record_audit_log(request, 'LOGIN', 'Auth', target=emp.email, details='Employee logged into portal.', actor=user_payload)
        return JsonResponse({'status': 'success', 'token': token, **user_payload})

    record_audit_log(
        request,
        'LOGIN_FAILED',
        'Auth',
        target=email,
        details='Invalid email or password attempt.',
        status='Failed',
        actor={'name': email, 'role': 'guest', 'email': email},
    )
    return JsonResponse({'status': 'error', 'message': 'Invalid email or password.'}, status=400)


def logout_api(request):
    if request.method != 'POST':
        return method_not_allowed()
    user = get_session_user(request)
    if user:
        record_audit_log(request, 'LOGOUT', 'Auth', target=user.get('email', ''), details='User logged out of portal.', actor=user)
    if request.headers.get('X-Tab-Auth') != '1':
        request.session.flush()
    return JsonResponse({'status': 'success', 'message': 'Logged out successfully.'})


def me_api(request):
    if request.method != 'GET':
        return method_not_allowed()
    user = get_session_user(request)
    if not user:
        return JsonResponse({'status': 'error', 'message': 'Not authenticated.'}, status=401)
    if user.get('role') == 'employee':
        emp = Employee.objects.filter(id=user.get('id')).first()
        if not emp or emp.status == 'Remove Employee':
            if request.headers.get('X-Tab-Auth') != '1':
                request.session.flush()
            return JsonResponse({'status': 'error', 'message': 'Session invalid.'}, status=401)
        user = {
            'role': 'employee',
            'id': emp.id,
            'name': f"{emp.first_name} {emp.last_name}",
            'email': emp.email,
            'code': emp.employee_id,
        }
        if request.headers.get('X-Tab-Auth') != '1':
            request.session['hrms_user'] = user
    return JsonResponse({'status': 'success', **user})


def next_employee_id_api(request):
    if request.method != 'GET':
        return method_not_allowed()
    _, err = require_auth(request, admin_only=True)
    if err:
        return err

    employees = Employee.objects.filter(employee_id__startswith='EMP')
    max_num = 0
    for emp in employees:
        match = re.match(r'EMP(\d+)', emp.employee_id)
        if match:
            num = int(match.group(1))
            if num > max_num:
                max_num = num
    next_id = f"EMP{max_num + 1:03d}"
    return JsonResponse({'next_id': next_id})


def department_list_api(request):
    if request.method != 'GET':
        return method_not_allowed()
    _, err = require_auth(request)
    if err:
        return err

    depts = Department.objects.all().order_by('id')
    data = [{'id': d.id, 'name': d.name, 'description': d.description or ''} for d in depts]
    return JsonResponse(data, safe=False)


def sync_employee_leave_statuses(today=None):
    if today is None:
        now_dt, _ = get_configured_now()
        today = now_dt.date()

    # Revert employees whose approved leave has ended
    on_leave_emps = Employee.objects.filter(status='On Leave')
    for emp in on_leave_emps:
        active_leave = LeaveRequest.objects.filter(
            employee=emp,
            status='Approved',
            start_date__lte=today,
            end_date__gte=today,
        ).exists()
        if not active_leave:
            emp.status = 'Active'
            emp.save(update_fields=['status'])

    # Promote Active/Remote employees whose approved leave covers today
    active_leave_emp_ids = LeaveRequest.objects.filter(
        status='Approved',
        start_date__lte=today,
        end_date__gte=today,
    ).values_list('employee_id', flat=True).distinct()
    Employee.objects.filter(id__in=active_leave_emp_ids, status__in=['Active', 'Remote']).update(status='On Leave')


def _format_duration(record):
    if record.clock_in and record.clock_out:
        td = datetime.combine(record.date, record.clock_out) - datetime.combine(record.date, record.clock_in)
        if td.total_seconds() < 0:
            td += timedelta(days=1)
        total_minutes = int(td.total_seconds() // 60)
        hours, minutes = divmod(total_minutes, 60)
        return f"{hours}h {minutes}m"
    if record.clock_in:
        return "Active"
    return ""


def dashboard_stats_api(request):
    if request.method != 'GET':
        return method_not_allowed()
    user, err = require_auth(request)
    if err:
        return err

    now_dt, _ = get_configured_now()
    today = now_dt.date()
    sync_employee_leave_statuses(today)

    raw_emp_id = request.GET.get('employee_id')
    if user.get('role') == 'employee':
        emp_id = user.get('id')
    elif raw_emp_id:
        emp_id, id_err = parse_int(raw_emp_id, 'employee_id')
        if id_err:
            return id_err
    else:
        emp_id = None

    if emp_id is not None:
        try:
            emp = Employee.objects.get(id=emp_id)
        except Employee.DoesNotExist:
            return JsonResponse({'status': 'error', 'message': 'Employee not found.'}, status=404)

        total_emp = Employee.objects.exclude(status='Remove Employee').count()
        active_emp = Employee.objects.filter(status__in=['Active', 'Remote']).count()

        leaves_today = LeaveRequest.objects.filter(
            employee=emp,
            status='Approved',
            start_date__lte=today,
            end_date__gte=today,
        ).count()

        attendance_today = Attendance.objects.filter(employee=emp, date=today)
        present_today = attendance_today.filter(status__in=['Present', 'Late']).count()
        late_today = attendance_today.filter(status='Late').count()

        last_30_days = today - timedelta(days=30)
        att_records = Attendance.objects.filter(employee=emp, date__gte=last_30_days)
        total_workdays = att_records.count()
        present_workdays = att_records.filter(status__in=['Present', 'Late']).count()
        personal_rate = (present_workdays / total_workdays * 100) if total_workdays > 0 else 100.0

        pending_leaves = LeaveRequest.objects.filter(employee=emp, status='Pending').count()
        open_positions = Career.objects.filter(status='Active').count()

        dept_breakdown = []
        for d in Department.objects.prefetch_related('employees'):
            count = d.employees.exclude(status='Remove Employee').count()
            dept_breakdown.append({'name': d.name, 'count': count})

        attendance_trend = []
        for i in range(6, -1, -1):
            d = today - timedelta(days=i)
            has_record = Attendance.objects.filter(employee=emp, date=d, status__in=['Present', 'Late']).exists()
            attendance_trend.append({
                'date': d.strftime('%a'),
                'rate': 100.0 if has_record else 0.0,
            })

        activities = [
            {"time": "Just now", "type": "system", "message": f"Welcome, {emp.first_name}! Logged into Personal Portal."}
        ]
        for att in Attendance.objects.filter(employee=emp).order_by('-id')[:2]:
            activities.append({
                "time": att.date.strftime('%b %d'),
                "type": "attendance",
                "message": f"You clocked in as {att.status} at {att.clock_in}.",
            })
        for l in LeaveRequest.objects.filter(employee=emp).order_by('-applied_on')[:2]:
            activities.append({
                "time": l.applied_on.strftime('%b %d'),
                "type": "leave",
                "message": f"Your leave request of {l.leave_type} is {l.status}.",
            })

        notifs = []
        for rpl in LeaveRequest.objects.filter(employee=emp, status__in=['Approved', 'Rejected']).order_by('-id')[:5]:
            notifs.append({
                'id': rpl.id,
                'type': 'leave',
                'leave_type': rpl.leave_type,
                'status': rpl.status,
                'employee_name': f"{emp.first_name} {emp.last_name}",
                'time': rpl.applied_on.strftime('%b %d'),
            })

        att_logs = []
        for r in Attendance.objects.filter(employee=emp).order_by('-date', '-clock_in')[:5]:
            att_logs.append({
                'employee_name': f"{r.employee.first_name} {r.employee.last_name}",
                'employee_code': r.employee.employee_id,
                'date': r.date.strftime('%Y-%m-%d'),
                'clock_in': r.clock_in.strftime('%H:%M:%S') if r.clock_in else '--:--:--',
                'clock_out': r.clock_out.strftime('%H:%M:%S') if r.clock_out else 'Active',
                'duration': _format_duration(r),
                'status': r.status,
            })

        return JsonResponse({
            'total_employees': total_emp,
            'active_employees': active_emp,
            'leaves_today': leaves_today,
            'present_today': present_today,
            'late_today': late_today,
            'attendance_rate': round(personal_rate, 1),
            'pending_leaves': pending_leaves,
            'open_positions': open_positions,
            'departments': dept_breakdown,
            'attendance_trend': attendance_trend,
            'activities': activities[:6],
            'notifications': notifs,
            'attendance_logs': att_logs,
        })

    # Admin global calculations
    total_emp = Employee.objects.exclude(status='Remove Employee').count()
    active_emp = Employee.objects.filter(status__in=['Active', 'Remote']).count()

    leaves_today = LeaveRequest.objects.filter(
        status='Approved',
        start_date__lte=today,
        end_date__gte=today,
    ).count()

    attendance_today = Attendance.objects.filter(date=today)
    present_today = attendance_today.filter(status__in=['Present', 'Late']).count()
    late_today = attendance_today.filter(status='Late').count()
    open_positions = Career.objects.filter(status='Active').count()

    dept_breakdown = []
    for d in Department.objects.prefetch_related('employees'):
        count = d.employees.exclude(status='Remove Employee').count()
        dept_breakdown.append({'name': d.name, 'count': count})

    attendance_trend = []
    for i in range(6, -1, -1):
        d = today - timedelta(days=i)
        day_att = Attendance.objects.filter(date=d)
        total_records = day_att.count()
        present = day_att.filter(status__in=['Present', 'Late']).count()
        rate = (present / total_records * 100) if total_records > 0 else 0.0
        attendance_trend.append({
            'date': d.strftime('%a'),
            'rate': round(rate, 1),
        })

    pending_leaves = LeaveRequest.objects.filter(status='Pending').count()

    activities = []
    for log in AuditLog.objects.all()[:6]:
        local_dt = timezone.localtime(log.created_at, now_dt.tzinfo)
        time_label = local_dt.strftime('%H:%M') if local_dt.date() == today else local_dt.strftime('%b %d')
        activities.append({
            "time": time_label,
            "type": log.module.lower(),
            "message": f"{log.actor_name}: {log.details or log.action}",
        })
    if not activities:
        activities = [
            {"time": "Just now", "type": "system", "message": "Smart HRMS portal active and synchronized."}
        ]

    notifs = []
    for pr in LeaveRequest.objects.filter(status='Pending').select_related('employee').order_by('-id'):
        notifs.append({
            'id': pr.id,
            'type': 'leave',
            'status': 'Pending',
            'leave_type': pr.leave_type,
            'employee_name': f"{pr.employee.first_name} {pr.employee.last_name}",
            'time': pr.applied_on.strftime('%H:%M' if pr.applied_on.date() == today else '%b %d'),
        })
    for la in Attendance.objects.filter(date=today, status='Late').select_related('employee'):
        notifs.append({
            'id': la.id,
            'type': 'attendance',
            'status': 'Late',
            'employee_name': f"{la.employee.first_name} {la.employee.last_name}",
            'time': la.clock_in.strftime('%H:%M'),
        })

    att_logs = []
    for r in Attendance.objects.select_related('employee').order_by('-date', '-clock_in')[:5]:
        att_logs.append({
            'employee_name': f"{r.employee.first_name} {r.employee.last_name}",
            'employee_code': r.employee.employee_id,
            'date': r.date.strftime('%Y-%m-%d'),
            'clock_in': r.clock_in.strftime('%H:%M:%S') if r.clock_in else '--:--:--',
            'clock_out': r.clock_out.strftime('%H:%M:%S') if r.clock_out else 'Active',
            'duration': _format_duration(r),
            'status': r.status,
        })

    return JsonResponse({
        'total_employees': total_emp,
        'active_employees': active_emp,
        'leaves_today': leaves_today,
        'present_today': present_today,
        'late_today': late_today,
        'attendance_rate': round((present_today / active_emp * 100) if active_emp > 0 else 0.0, 1),
        'pending_leaves': pending_leaves,
        'open_positions': open_positions,
        'departments': dept_breakdown,
        'attendance_trend': attendance_trend,
        'activities': activities[:6],
        'notifications': notifs,
        'attendance_logs': att_logs,
    })


def employee_list_api(request):
    if request.method == 'GET':
        _, err = require_auth(request, admin_only=True)
        if err:
            return err

        q = request.GET.get('q', '').strip()
        dept_id = request.GET.get('department', '').strip()
        status = request.GET.get('status', '').strip()

        employees = Employee.objects.select_related('department', 'shift').all().order_by('id')

        if q:
            employees = employees.filter(
                Q(first_name__icontains=q) |
                Q(last_name__icontains=q) |
                Q(email__icontains=q) |
                Q(employee_id__icontains=q)
            )
        if dept_id:
            dept_int, dept_err = parse_int(dept_id, 'department')
            if dept_err:
                return dept_err
            employees = employees.filter(department_id=dept_int)
        if status:
            employees = employees.filter(status=status)

        return JsonResponse([serialize_employee(e) for e in employees], safe=False)

    if request.method == 'POST':
        _, err = require_auth(request, admin_only=True)
        if err:
            return err

        data, json_err = parse_json_body(request)
        if json_err:
            return json_err

        emp_code = (data.get('employee_id') or '').strip()
        first_name = (data.get('first_name') or '').strip()
        last_name = (data.get('last_name') or '').strip()
        email = (data.get('email') or '').strip().lower()
        role = (data.get('role') or '').strip()

        if not all([emp_code, first_name, last_name, email, role]):
            return JsonResponse({'status': 'error', 'message': 'Employee ID, name, email, and role are required.'}, status=400)

        try:
            salary = float(data.get('salary', 30000.0))
            if salary < 0:
                return JsonResponse({'status': 'error', 'message': 'Salary cannot be negative.'}, status=400)
        except (TypeError, ValueError):
            return JsonResponse({'status': 'error', 'message': 'Invalid salary value.'}, status=400)

        valid_statuses = {choice[0] for choice in Employee.STATUS_CHOICES}
        status_val = data.get('status', 'Active')
        if status_val not in valid_statuses:
            return JsonResponse({'status': 'error', 'message': 'Invalid employee status.'}, status=400)

        now_dt, _ = get_configured_now()
        date_joined_raw = (data.get('date_joined') or '').strip() or now_dt.date().strftime('%Y-%m-%d')
        try:
            date_joined_val = datetime.strptime(date_joined_raw, '%Y-%m-%d').date()
        except ValueError:
            return JsonResponse({'status': 'error', 'message': 'Invalid date_joined format. Use YYYY-MM-DD.'}, status=400)

        dept = None
        if data.get('department_id'):
            dept_id, d_err = parse_int(data.get('department_id'), 'department_id')
            if d_err:
                return d_err
            dept = Department.objects.filter(id=dept_id).first()
            if not dept:
                return JsonResponse({'status': 'error', 'message': 'Department not found.'}, status=400)

        shift = None
        if data.get('shift_id'):
            shift_id, s_err = parse_int(data.get('shift_id'), 'shift_id')
            if s_err:
                return s_err
            shift = Shift.objects.filter(id=shift_id).first()
            if not shift:
                return JsonResponse({'status': 'error', 'message': 'Shift not found.'}, status=400)

        if Employee.objects.filter(employee_id__iexact=emp_code).exists():
            return JsonResponse({'status': 'error', 'message': 'Employee ID already exists.'}, status=400)
        if Employee.objects.filter(email__iexact=email).exists():
            return JsonResponse({'status': 'error', 'message': 'Work email already exists.'}, status=400)

        raw_pwd = (data.get('password') or '').strip() or emp_code
        try:
            emp = Employee(
                employee_id=emp_code,
                first_name=first_name,
                last_name=last_name,
                email=email,
                phone=(data.get('phone') or '').strip(),
                department=dept,
                shift=shift,
                role=role,
                salary=salary,
                date_joined=date_joined_val,
                status=status_val,
                bio=(data.get('bio') or '').strip(),
            )
            emp.set_password(raw_pwd)
            emp.save()
            record_audit_log(
                request,
                'CREATE_EMPLOYEE',
                'Employees',
                target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
                details=f"Added employee {emp.first_name} {emp.last_name} as {emp.role} ({emp.status}).",
            )
            return JsonResponse({'status': 'success', 'employee': serialize_employee(emp)}, status=201)
        except IntegrityError:
            return JsonResponse({'status': 'error', 'message': 'Duplicate employee ID or email.'}, status=400)

    return method_not_allowed()


def employee_detail_api(request, emp_id):
    if request.method not in ('GET', 'PUT', 'DELETE'):
        return method_not_allowed()

    user, err = require_auth(request, admin_only=(request.method != 'GET'))
    if err:
        return err

    if request.method == 'GET' and user.get('role') != 'admin' and user.get('id') != emp_id:
        return JsonResponse({'status': 'error', 'message': 'Permission denied.'}, status=403)

    try:
        emp = Employee.objects.select_related('department', 'shift').get(id=emp_id)
    except Employee.DoesNotExist:
        return JsonResponse({'status': 'error', 'message': 'Employee not found.'}, status=404)

    if request.method == 'GET':
        now_dt, _ = get_configured_now()
        today_year = now_dt.date().year
        leaves = LeaveRequest.objects.filter(employee=emp)
        pending = leaves.filter(status='Pending').count()

        paid_used = sick_used = parental_used = unpaid_used = 0
        for l in leaves.filter(status='Approved', start_date__year=today_year):
            days = (l.end_date - l.start_date).days + 1
            if l.leave_type == 'Paid Leave':
                paid_used += days
            elif l.leave_type == 'Sick Leave':
                sick_used += days
            elif l.leave_type == 'Parental Leave':
                parental_used += days
            elif l.leave_type == 'Unpaid Leave':
                unpaid_used += days

        payload = serialize_employee(emp)
        payload['leave_stats'] = {
            'pending': pending,
            'paid_used': paid_used,
            'sick_used': sick_used,
            'parental_used': parental_used,
            'unpaid_used': unpaid_used,
        }
        return JsonResponse(payload)

    if request.method == 'PUT':
        data, json_err = parse_json_body(request)
        if json_err:
            return json_err

        if 'first_name' in data:
            val = (data.get('first_name') or '').strip()
            if not val:
                return JsonResponse({'status': 'error', 'message': 'First name cannot be empty.'}, status=400)
            emp.first_name = val
        if 'last_name' in data:
            val = (data.get('last_name') or '').strip()
            if not val:
                return JsonResponse({'status': 'error', 'message': 'Last name cannot be empty.'}, status=400)
            emp.last_name = val
        if 'email' in data:
            val = (data.get('email') or '').strip().lower()
            if not val:
                return JsonResponse({'status': 'error', 'message': 'Email cannot be empty.'}, status=400)
            if Employee.objects.filter(email__iexact=val).exclude(id=emp.id).exists():
                return JsonResponse({'status': 'error', 'message': 'Work email already exists.'}, status=400)
            emp.email = val
        if 'phone' in data:
            emp.phone = (data.get('phone') or '').strip()
        if 'role' in data:
            val = (data.get('role') or '').strip()
            if not val:
                return JsonResponse({'status': 'error', 'message': 'Role cannot be empty.'}, status=400)
            emp.role = val
        if 'salary' in data:
            try:
                sal = float(data['salary'])
                if sal < 0:
                    return JsonResponse({'status': 'error', 'message': 'Salary cannot be negative.'}, status=400)
                emp.salary = sal
            except (TypeError, ValueError):
                return JsonResponse({'status': 'error', 'message': 'Invalid salary value.'}, status=400)
        if 'status' in data:
            valid_statuses = {choice[0] for choice in Employee.STATUS_CHOICES}
            if data['status'] not in valid_statuses:
                return JsonResponse({'status': 'error', 'message': 'Invalid employee status.'}, status=400)
            emp.status = data['status']
        if 'bio' in data:
            emp.bio = (data.get('bio') or '').strip()
        if 'date_joined' in data and data['date_joined']:
            try:
                emp.date_joined = datetime.strptime(str(data['date_joined']), '%Y-%m-%d').date()
            except ValueError:
                return JsonResponse({'status': 'error', 'message': 'Invalid date_joined format.'}, status=400)

        if data.get('password'):
            emp.set_password(str(data['password']).strip())

        if 'department_id' in data:
            if data['department_id']:
                dept_id, d_err = parse_int(data['department_id'], 'department_id')
                if d_err:
                    return d_err
                dept = Department.objects.filter(id=dept_id).first()
                if not dept:
                    return JsonResponse({'status': 'error', 'message': 'Department not found.'}, status=400)
                emp.department = dept
            else:
                emp.department = None

        if 'shift_id' in data:
            if data['shift_id']:
                shift_id, s_err = parse_int(data['shift_id'], 'shift_id')
                if s_err:
                    return s_err
                shift = Shift.objects.filter(id=shift_id).first()
                if not shift:
                    return JsonResponse({'status': 'error', 'message': 'Shift not found.'}, status=400)
                emp.shift = shift
            else:
                emp.shift = None

        emp.save()
        record_audit_log(
            request,
            'UPDATE_EMPLOYEE',
            'Employees',
            target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
            details=f"Updated profile for {emp.first_name} {emp.last_name} ({emp.role}, {emp.status}).",
        )
        return JsonResponse({'status': 'success', 'employee': serialize_employee(emp)})

    # DELETE
    emp_label = f"{emp.first_name} {emp.last_name} ({emp.employee_id})"
    emp.delete()
    record_audit_log(
        request,
        'DELETE_EMPLOYEE',
        'Employees',
        target=emp_label,
        details=f"Deleted employee record {emp_label}.",
    )
    return JsonResponse({'status': 'success', 'message': 'Employee deleted'})


def leave_list_api(request):
    if request.method == 'GET':
        user, err = require_auth(request)
        if err:
            return err

        raw_emp_id = request.GET.get('employee_id')
        if user.get('role') == 'employee':
            emp_id = user.get('id')
            leaves = LeaveRequest.objects.filter(employee_id=emp_id).select_related('employee').order_by('-id')
        elif raw_emp_id:
            emp_id, id_err = parse_int(raw_emp_id, 'employee_id')
            if id_err:
                return id_err
            leaves = LeaveRequest.objects.filter(employee_id=emp_id).select_related('employee').order_by('-id')
        else:
            leaves = LeaveRequest.objects.select_related('employee').order_by('-id')

        data = [
            {
                'id': l.id,
                'employee_id': l.employee.id,
                'employee_name': f"{l.employee.first_name} {l.employee.last_name}",
                'employee_code': l.employee.employee_id,
                'leave_type': l.leave_type,
                'start_date': l.start_date.strftime('%Y-%m-%d'),
                'end_date': l.end_date.strftime('%Y-%m-%d'),
                'reason': l.reason,
                'status': l.status,
                'applied_on': l.applied_on.strftime('%Y-%m-%d %H:%M'),
            }
            for l in leaves
        ]
        return JsonResponse(data, safe=False)

    if request.method == 'POST':
        user, err = require_auth(request)
        if err:
            return err

        data, json_err = parse_json_body(request)
        if json_err:
            return json_err

        if user.get('role') == 'employee':
            target_emp_id = user.get('id')
        else:
            target_emp_id, id_err = parse_int(data.get('employee_id'), 'employee_id')
            if id_err:
                return id_err

        try:
            emp = Employee.objects.get(id=target_emp_id)
        except Employee.DoesNotExist:
            return JsonResponse({'status': 'error', 'message': 'Employee not found.'}, status=404)

        leave_type = (data.get('leave_type') or '').strip()
        valid_leave_types = {choice[0] for choice in LeaveRequest.LEAVE_TYPE_CHOICES}
        if leave_type not in valid_leave_types:
            return JsonResponse({'status': 'error', 'message': 'Valid leave type is required.'}, status=400)

        reason = (data.get('reason') or '').strip()
        if not reason:
            return JsonResponse({'status': 'error', 'message': 'Leave reason is required.'}, status=400)

        start_date_str = data.get('start_date')
        end_date_str = data.get('end_date')
        if not start_date_str or not end_date_str:
            return JsonResponse({'status': 'error', 'message': 'Start date and end date are required.'}, status=400)

        try:
            start_date = datetime.strptime(start_date_str, '%Y-%m-%d').date()
            end_date = datetime.strptime(end_date_str, '%Y-%m-%d').date()
        except (ValueError, TypeError):
            return JsonResponse({'status': 'error', 'message': 'Invalid date format. Use YYYY-MM-DD.'}, status=400)

        now_dt, _ = get_configured_now()
        today = now_dt.date()
        if start_date < today:
            return JsonResponse({'status': 'error', 'message': 'Cannot submit leave request for past dates.'}, status=400)
        if end_date < start_date:
            return JsonResponse({'status': 'error', 'message': 'End date cannot be before start date.'}, status=400)

        overlap = LeaveRequest.objects.filter(
            employee=emp,
            status__in=['Pending', 'Approved'],
            start_date__lte=end_date,
            end_date__gte=start_date,
        ).exists()
        if overlap:
            return JsonResponse({'status': 'error', 'message': 'You already have a pending or approved leave overlapping these dates.'}, status=400)

        if leave_type in LEAVE_ANNUAL_LIMITS:
            requested_days = (end_date - start_date).days + 1
            used_days = sum(
                (l.end_date - l.start_date).days + 1
                for l in LeaveRequest.objects.filter(
                    employee=emp,
                    leave_type=leave_type,
                    status='Approved',
                    start_date__year=start_date.year,
                )
            )
            limit = LEAVE_ANNUAL_LIMITS[leave_type]
            if used_days + requested_days > limit:
                remaining = max(0, limit - used_days)
                return JsonResponse(
                    {'status': 'error', 'message': f'Insufficient {leave_type} balance ({remaining} day(s) remaining).'},
                    status=400,
                )

        l = LeaveRequest.objects.create(
            employee=emp,
            leave_type=leave_type,
            start_date=start_date,
            end_date=end_date,
            reason=reason,
            status='Pending',
        )
        record_audit_log(
            request,
            'SUBMIT_LEAVE',
            'Leave',
            target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
            details=f"Submitted {leave_type} request ({start_date} to {end_date}).",
        )
        return JsonResponse({'status': 'success', 'leave_id': l.id})

    return method_not_allowed()


def leave_action_api(request, req_id):
    if request.method == 'POST':
        _, err = require_auth(request, admin_only=True)
        if err:
            return err

        data, json_err = parse_json_body(request)
        if json_err:
            return json_err

        status = data.get('status')
        if status not in ['Approved', 'Rejected']:
            return JsonResponse({'status': 'error', 'message': 'Invalid status'}, status=400)

        try:
            req = LeaveRequest.objects.select_related('employee').get(id=req_id)
        except LeaveRequest.DoesNotExist:
            return JsonResponse({'status': 'error', 'message': 'Leave request not found.'}, status=404)

        old_status = req.status
        req.status = status
        req.save()

        now_dt, _ = get_configured_now()
        today = now_dt.date()
        if status == 'Approved' and req.start_date <= today <= req.end_date:
            req.employee.status = 'On Leave'
            req.employee.save(update_fields=['status'])
        elif old_status == 'Approved' and status == 'Rejected':
            if req.employee.status == 'On Leave':
                other_active_leave = LeaveRequest.objects.filter(
                    employee=req.employee,
                    status='Approved',
                    start_date__lte=today,
                    end_date__gte=today,
                ).exclude(id=req.id).exists()
                if not other_active_leave:
                    req.employee.status = 'Active'
                    req.employee.save(update_fields=['status'])

        record_audit_log(
            request,
            f'{status.upper()}_LEAVE' if status == 'Rejected' else 'APPROVE_LEAVE',
            'Leave',
            target=f"{req.employee.first_name} {req.employee.last_name} ({req.employee.employee_id})",
            details=f"{status} {req.leave_type} request #{req.id} ({req.start_date} to {req.end_date}).",
        )
        return JsonResponse({'status': 'success', 'message': f'Leave request {status.lower()}'})

    if request.method == 'DELETE':
        user, err = require_auth(request)
        if err:
            return err

        try:
            req = LeaveRequest.objects.select_related('employee').get(id=req_id)
        except LeaveRequest.DoesNotExist:
            return JsonResponse({'status': 'error', 'message': 'Leave request not found.'}, status=404)

        if user.get('role') != 'admin' and req.employee_id != user.get('id'):
            return JsonResponse({'status': 'error', 'message': 'Permission denied.'}, status=403)

        if req.status != 'Pending':
            return JsonResponse({'status': 'error', 'message': 'Only pending leave requests can be withdrawn.'}, status=400)

        target_label = f"{req.employee.first_name} {req.employee.last_name} ({req.employee.employee_id})"
        leave_desc = f"{req.leave_type} #{req.id} ({req.start_date} to {req.end_date})"
        req.delete()
        record_audit_log(
            request,
            'WITHDRAW_LEAVE',
            'Leave',
            target=target_label,
            details=f"Withdrew pending {leave_desc}.",
        )
        return JsonResponse({'status': 'success', 'message': 'Leave request withdrawn successfully.'})

    return method_not_allowed()


def attendance_list_api(request):
    if request.method != 'GET':
        return method_not_allowed()

    user, err = require_auth(request)
    if err:
        return err

    raw_emp_id = request.GET.get('employee_id')
    if user.get('role') == 'employee':
        emp_id = user.get('id')
        records = Attendance.objects.filter(employee_id=emp_id).select_related('employee').order_by('-date', '-clock_in')
    elif raw_emp_id:
        emp_id, id_err = parse_int(raw_emp_id, 'employee_id')
        if id_err:
            return id_err
        records = Attendance.objects.filter(employee_id=emp_id).select_related('employee').order_by('-date', '-clock_in')
    else:
        records = Attendance.objects.select_related('employee').order_by('-date', '-clock_in')

    data = [
        {
            'id': r.id,
            'employee_id': r.employee_id,
            'employee_name': f"{r.employee.first_name} {r.employee.last_name}",
            'employee_code': r.employee.employee_id,
            'date': r.date.strftime('%Y-%m-%d'),
            'clock_in': r.clock_in.strftime('%H:%M:%S') if r.clock_in else '--:--:--',
            'clock_out': r.clock_out.strftime('%H:%M:%S') if r.clock_out else 'Active',
            'status': r.status,
        }
        for r in records
    ]
    return JsonResponse(data, safe=False)


def attendance_clock_api(request):
    if request.method != 'POST':
        return method_not_allowed()

    user, err = require_auth(request)
    if err:
        return err

    data, json_err = parse_json_body(request)
    if json_err:
        return json_err

    if user.get('role') == 'employee':
        target_emp_id = user.get('id')
    else:
        target_emp_id, id_err = parse_int(data.get('employee_id'), 'employee_id')
        if id_err:
            return id_err

    try:
        emp = Employee.objects.select_related('shift').get(id=target_emp_id)
    except Employee.DoesNotExist:
        return JsonResponse({'status': 'error', 'message': 'Employee not found.'}, status=404)

    action = data.get('action')
    now_dt, cfg = get_configured_now()
    today = now_dt.date()
    now_time = now_dt.time().replace(microsecond=0)

    if emp.status in ('Inactive', 'Remove Employee'):
        return JsonResponse({'status': 'error', 'message': f'Cannot clock in/out while employee status is {emp.status}.'}, status=400)

    has_approved_leave = LeaveRequest.objects.filter(
        employee=emp,
        status='Approved',
        start_date__lte=today,
        end_date__gte=today,
    ).exists()
    if emp.status == 'On Leave' or has_approved_leave:
        return JsonResponse({'status': 'error', 'message': 'Cannot clock in/out while on leave.'}, status=400)

    if action == 'clock_in':
        if Attendance.objects.filter(employee=emp, date=today).exists():
            return JsonResponse({'status': 'error', 'message': 'Already clocked in today.'}, status=400)

        shift_start = emp.shift.start_time if emp.shift else cfg.default_shift_start
        shift_end = emp.shift.end_time if emp.shift else datetime.strptime('18:00:00', '%H:%M:%S').time()
        grace = emp.shift.grace_period if emp.shift else cfg.default_grace_period

        now_naive = datetime.combine(today, now_time)
        if shift_end < shift_start and now_time < shift_end:
            # Post-midnight check-in for an overnight shift that started yesterday
            shift_dt = datetime.combine(today - timedelta(days=1), shift_start)
        else:
            shift_dt = datetime.combine(today, shift_start)

        cutoff_dt = shift_dt + timedelta(minutes=grace)
        status = 'Late' if now_naive > cutoff_dt else 'Present'

        Attendance.objects.create(
            employee=emp,
            date=today,
            clock_in=now_time,
            status=status,
        )
        record_audit_log(
            request,
            'CLOCK_IN',
            'Attendance',
            target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
            details=f"Clocked in at {now_time.strftime('%H:%M:%S')} ({status}).",
        )
        return JsonResponse({
            'status': 'success',
            'message': 'Clock in success',
            'time': now_time.strftime('%H:%M:%S'),
            'attendance_status': status,
        })

    if action == 'clock_out':
        att = Attendance.objects.filter(employee=emp, date=today).first()
        if not att:
            return JsonResponse({'status': 'error', 'message': 'No clock-in record found for today.'}, status=400)
        if att.clock_out:
            return JsonResponse({'status': 'error', 'message': 'Already clocked out today.'}, status=400)

        att.clock_out = now_time
        att.save()
        record_audit_log(
            request,
            'CLOCK_OUT',
            'Attendance',
            target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
            details=f"Clocked out at {now_time.strftime('%H:%M:%S')}.",
        )
        return JsonResponse({
            'status': 'success',
            'message': 'Clock out success',
            'time': now_time.strftime('%H:%M:%S'),
        })

    return JsonResponse({'status': 'error', 'message': 'Invalid action'}, status=400)


def payroll_api(request):
    if request.method != 'GET':
        return method_not_allowed()

    user, err = require_auth(request)
    if err:
        return err

    raw_emp_id = request.GET.get('employee_id')
    if not raw_emp_id:
        return JsonResponse({'status': 'error', 'message': 'Employee ID is required'}, status=400)

    emp_id, id_err = parse_int(raw_emp_id, 'employee_id')
    if id_err:
        return id_err

    if user.get('role') != 'admin' and user.get('id') != emp_id:
        return JsonResponse({'status': 'error', 'message': 'Permission denied.'}, status=403)

    now_dt, _ = get_configured_now()
    month_year = request.GET.get('month_year') or now_dt.date().strftime('%B %Y')

    try:
        emp = Employee.objects.select_related('department').get(id=emp_id)
    except Employee.DoesNotExist:
        return JsonResponse({'status': 'error', 'message': 'Employee not found'}, status=404)

    basic = float(emp.salary)
    house_rent = basic * 0.12
    medical = basic * 0.05
    conveyance = basic * 0.08
    gross_earnings = basic + house_rent + medical + conveyance

    prof_tax = 200.0
    pf = basic * 0.12
    income_tax = basic * 0.10 if basic > 50000.0 else basic * 0.05
    total_deductions = prof_tax + pf + income_tax
    net_pay = gross_earnings - total_deductions

    record_audit_log(
        request,
        'GENERATE_PAYSLIP',
        'Payroll',
        target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})",
        details=f"Generated payslip for {month_year} (Net: ₹{round(net_pay, 2)}).",
    )
    return JsonResponse({
        'employee_id': emp.employee_id,
        'employee_name': f"{emp.first_name} {emp.last_name}",
        'department': emp.department.name if emp.department else 'Unassigned',
        'role': emp.role,
        'basic_salary': round(basic, 2),
        'allowances': {
            'house_rent': round(house_rent, 2),
            'medical': round(medical, 2),
            'conveyance': round(conveyance, 2),
            'total': round(house_rent + medical + conveyance, 2),
        },
        'deductions': {
            'professional_tax': round(prof_tax, 2),
            'provident_fund': round(pf, 2),
            'income_tax': round(income_tax, 2),
            'total': round(total_deductions, 2),
        },
        'gross_earnings': round(gross_earnings, 2),
        'total_deductions': round(total_deductions, 2),
        'net_pay': round(net_pay, 2),
        'month_year': month_year,
    })


def _serialize_career(c):
    return {
        'id': c.id,
        'title': c.title,
        'department_id': c.department.id if c.department else None,
        'department_name': c.department.name if c.department else 'Unassigned',
        'experience': c.experience,
        'status': c.status,
    }


def careers_list_api(request):
    if request.method == 'GET':
        _, err = require_auth(request)
        if err:
            return err
        careers = Career.objects.select_related('department').all().order_by('-id')
        return JsonResponse([_serialize_career(c) for c in careers], safe=False)

    if request.method == 'POST':
        _, err = require_auth(request, admin_only=True)
        if err:
            return err

        body, json_err = parse_json_body(request)
        if json_err:
            return json_err

        title = (body.get('title') or '').strip()
        experience = (body.get('experience') or '0-2 Years').strip()
        status = body.get('status', 'Active')
        valid_statuses = {choice[0] for choice in Career.STATUS_CHOICES}

        if not title:
            return JsonResponse({'status': 'error', 'message': 'Job title is required.'}, status=400)
        if status not in valid_statuses:
            return JsonResponse({'status': 'error', 'message': 'Invalid career status.'}, status=400)

        dept = None
        if body.get('department_id'):
            dept_id, d_err = parse_int(body['department_id'], 'department_id')
            if d_err:
                return d_err
            dept = Department.objects.filter(id=dept_id).first()
            if not dept:
                return JsonResponse({'status': 'error', 'message': 'Department not found.'}, status=400)

        career = Career.objects.create(
            title=title,
            department=dept,
            experience=experience,
            status=status,
        )
        record_audit_log(
            request,
            'CREATE_CAREER',
            'Careers',
            target=career.title,
            details=f"Created job opening '{career.title}' ({career.status}).",
        )
        return JsonResponse({'status': 'success', 'career': _serialize_career(career)}, status=201)

    return method_not_allowed()


def career_detail_api(request, career_id):
    if request.method not in ('GET', 'PUT', 'DELETE'):
        return method_not_allowed()

    _, err = require_auth(request, admin_only=(request.method != 'GET'))
    if err:
        return err

    try:
        career = Career.objects.select_related('department').get(id=career_id)
    except Career.DoesNotExist:
        return JsonResponse({'status': 'error', 'message': 'Job opening not found.'}, status=404)

    if request.method == 'GET':
        return JsonResponse({'status': 'success', 'career': _serialize_career(career)})

    if request.method == 'PUT':
        body, json_err = parse_json_body(request)
        if json_err:
            return json_err

        if 'title' in body:
            title = (body.get('title') or '').strip()
            if not title:
                return JsonResponse({'status': 'error', 'message': 'Job title cannot be empty.'}, status=400)
            career.title = title
        if 'experience' in body:
            career.experience = (body.get('experience') or '').strip() or career.experience
        if 'status' in body:
            valid_statuses = {choice[0] for choice in Career.STATUS_CHOICES}
            if body['status'] not in valid_statuses:
                return JsonResponse({'status': 'error', 'message': 'Invalid career status.'}, status=400)
            career.status = body['status']
        if 'department_id' in body:
            if body['department_id']:
                dept_id, d_err = parse_int(body['department_id'], 'department_id')
                if d_err:
                    return d_err
                dept = Department.objects.filter(id=dept_id).first()
                if not dept:
                    return JsonResponse({'status': 'error', 'message': 'Department not found.'}, status=400)
                career.department = dept
            else:
                career.department = None

        career.save()
        record_audit_log(
            request,
            'UPDATE_CAREER',
            'Careers',
            target=career.title,
            details=f"Updated job opening '{career.title}' ({career.status}).",
        )
        return JsonResponse({'status': 'success', 'career': _serialize_career(career)})

    career_title = career.title
    career.delete()
    record_audit_log(
        request,
        'DELETE_CAREER',
        'Careers',
        target=career_title,
        details=f"Deleted job opening '{career_title}'.",
    )
    return JsonResponse({'status': 'success'})


def change_password_api(request, emp_id):
    if request.method != 'POST':
        return method_not_allowed()

    user, err = require_auth(request)
    if err:
        return err

    data, json_err = parse_json_body(request)
    if json_err:
        return json_err

    old_password = data.get('old_password') or ''
    new_password = (data.get('new_password') or '').strip()

    if len(new_password) < 4:
        return JsonResponse({'status': 'error', 'message': 'New password must be at least 4 characters long.'}, status=400)

    is_session_admin = user.get('role') == 'admin'

    if emp_id == 0:
        if not is_session_admin:
            return JsonResponse({'status': 'error', 'message': 'Administrator permission required.'}, status=403)
        cfg = SystemConfig.get_solo()
        if not cfg.check_admin_password(old_password):
            record_audit_log(request, 'CHANGE_PASSWORD_FAILED', 'Settings', target=cfg.admin_email, details='Admin password change failed (incorrect current password).', status='Failed')
            return JsonResponse({'status': 'error', 'message': 'Current admin password does not match'}, status=400)
        cfg.set_admin_password(new_password)
        cfg.save()
        new_token = issue_tab_token(user, _password_fingerprint(cfg.admin_password))
        record_audit_log(request, 'CHANGE_PASSWORD', 'Settings', target=cfg.admin_email, details='Admin updated portal password.')
        return JsonResponse({'status': 'success', 'message': 'Admin password changed successfully', 'token': new_token})

    if not is_session_admin and user.get('id') != emp_id:
        return JsonResponse({'status': 'error', 'message': 'Permission denied.'}, status=403)

    try:
        emp = Employee.objects.get(id=emp_id)
    except Employee.DoesNotExist:
        return JsonResponse({'status': 'error', 'message': 'Employee not found'}, status=404)

    if not is_session_admin:
        if not emp.check_password(old_password):
            record_audit_log(request, 'CHANGE_PASSWORD_FAILED', 'Settings', target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})", details='Employee password change failed (incorrect current password).', status='Failed')
            return JsonResponse({'status': 'error', 'message': 'Current password does not match'}, status=400)

    emp.set_password(new_password)
    emp.save()
    payload = {'status': 'success', 'message': 'Password changed successfully'}
    if not is_session_admin and user.get('id') == emp.id:
        payload['token'] = issue_tab_token(user, _password_fingerprint(emp.password))
    record_audit_log(request, 'CHANGE_PASSWORD', 'Settings', target=f"{emp.first_name} {emp.last_name} ({emp.employee_id})", details='Portal password updated.')
    return JsonResponse(payload)


def shifts_list_api(request):
    if request.method != 'GET':
        return method_not_allowed()
    _, err = require_auth(request)
    if err:
        return err

    shifts = Shift.objects.all()
    data = [
        {
            'id': s.id,
            'name': s.name,
            'start_time': s.start_time.strftime('%H:%M'),
            'end_time': s.end_time.strftime('%H:%M'),
            'grace_period': s.grace_period,
        }
        for s in shifts
    ]
    return JsonResponse({'status': 'success', 'shifts': data})


def settings_api(request):
    if request.method == 'GET':
        _, err = require_auth(request)
        if err:
            return err
        cfg = SystemConfig.get_solo()
        return JsonResponse({
            'status': 'success',
            'org_name': cfg.org_name,
            'timezone': 'IST' if cfg.timezone == 'Asia/Kolkata' else cfg.timezone,
            'shift_start': cfg.default_shift_start.strftime('%H:%M'),
            'grace_period': cfg.default_grace_period,
        })

    if request.method in ('POST', 'PUT'):
        _, err = require_auth(request, admin_only=True)
        if err:
            return err

        data, json_err = parse_json_body(request)
        if json_err:
            return json_err

        cfg = SystemConfig.get_solo()
        if data.get('org_name'):
            cfg.org_name = str(data['org_name']).strip()[:150]

        if 'timezone' in data:
            tz_val = str(data['timezone']).strip()
            tz_map = {'IST': 'Asia/Kolkata', 'Asia/Kolkata': 'Asia/Kolkata', 'UTC': 'UTC'}
            if tz_val not in tz_map:
                return JsonResponse({'status': 'error', 'message': 'Unsupported timezone.'}, status=400)
            cfg.timezone = tz_map[tz_val]

        if 'shift_start' in data:
            try:
                cfg.default_shift_start = datetime.strptime(str(data['shift_start']), '%H:%M').time()
            except ValueError:
                return JsonResponse({'status': 'error', 'message': 'Invalid shift_start format. Use HH:MM.'}, status=400)

        if 'grace_period' in data:
            grace, g_err = parse_int(data['grace_period'], 'grace_period')
            if g_err:
                return g_err
            if grace < 0 or grace > 120:
                return JsonResponse({'status': 'error', 'message': 'Grace period must be between 0 and 120 minutes.'}, status=400)
            cfg.default_grace_period = grace

        cfg.save()
        record_audit_log(
            request,
            'UPDATE_SETTINGS',
            'Settings',
            target=cfg.org_name,
            details=f"Updated system config (TZ: {cfg.timezone}, Shift Start: {cfg.default_shift_start.strftime('%H:%M')}, Grace: {cfg.default_grace_period}m).",
        )
        return JsonResponse({
            'status': 'success',
            'message': 'Settings saved successfully!',
            'org_name': cfg.org_name,
            'timezone': 'IST' if cfg.timezone == 'Asia/Kolkata' else cfg.timezone,
            'shift_start': cfg.default_shift_start.strftime('%H:%M'),
            'grace_period': cfg.default_grace_period,
        })

    return method_not_allowed()


def audit_logs_api(request):
    if request.method != 'GET':
        return method_not_allowed()

    _, err = require_auth(request, admin_only=True)
    if err:
        return err

    q = (request.GET.get('q') or '').strip()
    module = (request.GET.get('module') or '').strip()
    status = (request.GET.get('status') or '').strip()
    raw_limit = request.GET.get('limit', '150')
    limit, limit_err = parse_int(raw_limit, 'limit')
    if limit_err or limit <= 0:
        return JsonResponse({'status': 'error', 'message': 'Invalid limit parameter.'}, status=400)
    limit = min(limit, 500)

    logs = AuditLog.objects.all()
    if q:
        logs = logs.filter(
            Q(actor_name__icontains=q) |
            Q(actor_email__icontains=q) |
            Q(action__icontains=q) |
            Q(target__icontains=q) |
            Q(details__icontains=q) |
            Q(ip_address__icontains=q)
        )
    if module:
        logs = logs.filter(module__iexact=module)
    if status:
        logs = logs.filter(status__iexact=status)

    now_dt, _ = get_configured_now()
    tz = now_dt.tzinfo

    data = []
    for log in logs[:limit]:
        local_dt = timezone.localtime(log.created_at, tz)
        data.append({
            'id': log.id,
            'actor_name': log.actor_name,
            'actor_role': log.actor_role,
            'actor_email': log.actor_email,
            'action': log.action,
            'module': log.module,
            'target': log.target,
            'details': log.details,
            'ip_address': log.ip_address or '-',
            'status': log.status,
            'timestamp': local_dt.strftime('%Y-%m-%d %H:%M:%S'),
        })

    return JsonResponse({'status': 'success', 'logs': data, 'total': len(data)})


@csrf_exempt
def lead_inquiry_api(request):
    if request.method != 'POST':
        return JsonResponse({'status': 'error', 'message': 'Invalid request method'}, status=405)

    data, json_err = parse_json_body(request)
    if json_err:
        return json_err

    name = (data.get('name') or 'N/A').strip()
    email = (data.get('email') or 'N/A').strip()
    company = (data.get('company') or 'N/A').strip()
    size = (data.get('size') or 'N/A').strip()
    phone = (data.get('phone') or 'N/A').strip()
    message = (data.get('message') or '').strip()

    subject = f"New Smart HRMS Lead Inquiry: {name} ({company})"
    body = f"""You received a new lead demo inquiry from your Smart HRMS Website!

--------------------------------------------------
Prospect Name:  {name}
Work Email:     {email}
Company Name:   {company}
Team Size:      {size}
Phone Number:   {phone}
Inquiry Details: {message or 'Requested 14-Day Free Trial / Personal Demo'}
--------------------------------------------------
Submitted at:   {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}
Website Source: Smart HRMS Commercial Platform
"""
    recipient = getattr(settings, 'LEAD_NOTIFICATION_EMAIL', 'jayfaldu275@gmail.com')
    from_email = getattr(settings, 'DEFAULT_FROM_EMAIL', 'Smart HRMS Leads <noreply@smarthrms.com>')

    email_sent = False
    try:
        send_mail(
            subject=subject,
            message=body,
            from_email=from_email,
            recipient_list=[recipient],
            fail_silently=False,
        )
        email_sent = True
    except Exception:
        pass

    record_audit_log(
        request,
        'LEAD_INQUIRY',
        'Leads',
        target=f"{name} ({company})",
        details=f"Submitted demo/trial inquiry from {email}.",
        actor={'name': name, 'role': 'guest', 'email': email if '@' in email else ''},
    )
    return JsonResponse({
        'status': 'success',
        'message': f'Thank you {name}! Your inquiry has been received.',
        'email_sent': email_sent,
        'recipient': recipient,
    })
