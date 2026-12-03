from datetime import datetime, time, timedelta
import json

from django.test import Client, TestCase
from django.utils import timezone

from hrms.models import Attendance, AuditLog, Career, Department, Employee, LeaveRequest, Shift, SystemConfig


class HRMSModelAndAPITests(TestCase):
    def setUp(self):
        self.client = Client()
        self.config = SystemConfig.get_solo()

        self.dept = Department.objects.create(
            name='Engineering',
            description='Software engineering department',
        )

        self.shift = Shift.objects.create(
            name='Regular Shift',
            start_time=datetime.strptime('09:00', '%H:%M').time(),
            end_time=datetime.strptime('18:00', '%H:%M').time(),
            grace_period=5,
        )
        self.night_shift = Shift.objects.create(
            name='Night Shift',
            start_time=time(22, 0),
            end_time=time(7, 0),
            grace_period=15,
        )

        self.emp = Employee(
            employee_id='EMP001',
            first_name='Tony',
            last_name='Stark',
            email='tony@stark.com',
            department=self.dept,
            shift=self.shift,
            role='CTO',
            salary=250000.00,
            date_joined=timezone.localdate(),
            status='Active',
        )
        self.emp.set_password('password123')
        self.emp.save()

        self.emp2 = Employee(
            employee_id='EMP002',
            first_name='Bruce',
            last_name='Banner',
            email='bruce@stark.com',
            department=self.dept,
            shift=self.night_shift,
            role='Scientist',
            salary=120000.00,
            date_joined=timezone.localdate(),
            status='Active',
        )
        self.emp2.set_password('EMP002')
        self.emp2.save()

    def login_admin(self, password='1234'):
        return self.client.post(
            '/api/login/',
            data=json.dumps({'email': 'admin@hrms.com', 'password': password}),
            content_type='application/json',
        )

    def login_employee(self, email='tony@stark.com', password='password123'):
        return self.client.post(
            '/api/login/',
            data=json.dumps({'email': email, 'password': password}),
            content_type='application/json',
        )

    def test_frontend_routes_including_profile(self):
        for path in ['/', '/dashboard/', '/employees/', '/profile/', '/attendance/', '/leave-manager/', '/payroll/', '/settings/', '/careers/', '/audit-logs/']:
            res = self.client.get(path)
            self.assertEqual(res.status_code, 200, f'Expected 200 for {path}')

    def test_login_api_admin_and_logout(self):
        response = self.login_admin()
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data['status'], 'success')
        self.assertEqual(data['role'], 'admin')
        self.assertEqual(data['id'], 0)

        me_res = self.client.get('/api/me/')
        self.assertEqual(me_res.status_code, 200)
        self.assertEqual(me_res.json()['role'], 'admin')

        logout_res = self.client.post('/api/logout/')
        self.assertEqual(logout_res.status_code, 200)
        self.assertEqual(self.client.get('/api/me/').status_code, 401)

    def test_login_api_employee_hashed_password_and_legacy_upgrade(self):
        response = self.login_employee()
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data['status'], 'success')
        self.assertEqual(data['role'], 'employee')
        self.assertEqual(data['id'], self.emp.id)
        self.assertNotEqual(self.emp.password, 'password123')

        # Verify legacy plaintext password upgrades on first login
        Employee.objects.filter(id=self.emp2.id).update(password='legacyplain')
        self.emp2.refresh_from_db()
        res2 = self.login_employee('bruce@stark.com', 'legacyplain')
        self.assertEqual(res2.status_code, 200)
        self.emp2.refresh_from_db()
        self.assertNotEqual(self.emp2.password, 'legacyplain')
        self.assertTrue(self.emp2.check_password('legacyplain'))

    def test_unauthenticated_api_requests_rejected(self):
        for url in ['/api/employees/', '/api/departments/', '/api/stats/', f'/api/payroll/?employee_id={self.emp.id}', '/api/settings/']:
            res = self.client.get(url)
            self.assertEqual(res.status_code, 401, f'Expected 401 for unauthenticated {url}')

    def test_employee_cannot_access_admin_endpoints_or_other_users(self):
        self.login_employee()

        self.assertEqual(self.client.get('/api/employees/').status_code, 403)
        self.assertEqual(self.client.get('/api/employees/next-id/').status_code, 403)
        self.assertEqual(self.client.get(f'/api/employees/{self.emp2.id}/').status_code, 403)
        self.assertEqual(self.client.delete(f'/api/employees/{self.emp2.id}/').status_code, 403)
        self.assertEqual(self.client.get(f'/api/payroll/?employee_id={self.emp2.id}').status_code, 403)
        self.assertEqual(self.client.post('/api/settings/', data=json.dumps({'timezone': 'UTC'}), content_type='application/json').status_code, 403)

        # Employee cannot spoof is_admin flag in body to bypass old_password or reset another employee
        bypass_res = self.client.post(
            f'/api/employees/{self.emp2.id}/change-password/',
            data=json.dumps({'old_password': 'wrong', 'new_password': 'hacked', 'is_admin': True}),
            content_type='application/json',
        )
        self.assertEqual(bypass_res.status_code, 403)

        self_bypass = self.client.post(
            f'/api/employees/{self.emp.id}/change-password/',
            data=json.dumps({'old_password': 'wrong', 'new_password': 'hacked', 'is_admin': True}),
            content_type='application/json',
        )
        self.assertEqual(self_bypass.status_code, 400)

    def test_csrf_enforced_for_browser_posts(self):
        csrf_client = Client(enforce_csrf_checks=True)
        # GET / sets csrftoken cookie
        csrf_client.get('/')
        csrf_token = csrf_client.cookies['csrftoken'].value

        # Missing CSRF token -> 403
        res_no_csrf = csrf_client.post(
            '/api/login/',
            data=json.dumps({'email': 'admin@hrms.com', 'password': '1234'}),
            content_type='application/json',
        )
        self.assertEqual(res_no_csrf.status_code, 403)

        # Valid CSRF token -> 200
        res_with_csrf = csrf_client.post(
            '/api/login/',
            data=json.dumps({'email': 'admin@hrms.com', 'password': '1234'}),
            content_type='application/json',
            HTTP_X_CSRFTOKEN=csrf_token,
        )
        self.assertEqual(res_with_csrf.status_code, 200)

    def test_unsupported_methods_return_405_and_bad_ids_return_400(self):
        self.login_admin()
        self.assertEqual(self.client.get('/api/login/').status_code, 405)
        self.assertEqual(self.client.post('/api/departments/').status_code, 405)
        self.assertEqual(self.client.post('/api/shifts/').status_code, 405)
        self.assertEqual(self.client.get('/api/attendance/clock/').status_code, 405)
        self.assertEqual(self.client.get('/api/lead-inquiry/').status_code, 405)

        self.assertEqual(self.client.get('/api/employees/?department=abc').status_code, 400)
        self.assertEqual(self.client.get('/api/stats/?employee_id=abc').status_code, 400)
        self.assertEqual(self.client.get('/api/payroll/?employee_id=abc').status_code, 400)
        self.assertEqual(self.client.get('/api/leave-requests/?employee_id=abc').status_code, 400)
        self.assertEqual(self.client.get('/api/attendance/?employee_id=abc').status_code, 400)

    def test_department_and_employee_crud_apis(self):
        self.login_admin()
        res_dept = self.client.get('/api/departments/')
        self.assertEqual(res_dept.status_code, 200)
        self.assertEqual(len(res_dept.json()), 1)

        res_next = self.client.get('/api/employees/next-id/')
        self.assertEqual(res_next.status_code, 200)
        self.assertEqual(res_next.json()['next_id'], 'EMP003')

        res_list = self.client.get('/api/employees/')
        self.assertEqual(res_list.status_code, 200)
        self.assertEqual(len(res_list.json()), 2)

        res_create = self.client.post(
            '/api/employees/',
            data=json.dumps({
                'employee_id': 'EMP003',
                'first_name': 'Natasha',
                'last_name': 'Romanoff',
                'email': 'nat@stark.com',
                'department_id': self.dept.id,
                'shift_id': self.shift.id,
                'role': 'Agent',
                'salary': 90000,
                'date_joined': '2026-01-10',
                'status': 'Active',
            }),
            content_type='application/json',
        )
        self.assertEqual(res_create.status_code, 201)
        new_id = res_create.json()['employee']['id']

        res_upd = self.client.put(
            f'/api/employees/{new_id}/',
            data=json.dumps({'role': 'Senior Agent', 'salary': 95000}),
            content_type='application/json',
        )
        self.assertEqual(res_upd.status_code, 200)
        self.assertEqual(res_upd.json()['employee']['role'], 'Senior Agent')

        res_del = self.client.delete(f'/api/employees/{new_id}/')
        self.assertEqual(res_del.status_code, 200)

    def test_attendance_clock_and_inactive_guard(self):
        self.login_employee()

        response = self.client.post(
            '/api/attendance/clock/',
            data=json.dumps({'employee_id': self.emp.id, 'action': 'clock_in'}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)

        response_out = self.client.post(
            '/api/attendance/clock/',
            data=json.dumps({'employee_id': self.emp.id, 'action': 'clock_out'}),
            content_type='application/json',
        )
        self.assertEqual(response_out.status_code, 200)

        # Inactive employee cannot clock in
        self.emp2.status = 'Inactive'
        self.emp2.save()
        self.login_admin()
        res_inactive = self.client.post(
            '/api/attendance/clock/',
            data=json.dumps({'employee_id': self.emp2.id, 'action': 'clock_in'}),
            content_type='application/json',
        )
        self.assertEqual(res_inactive.status_code, 400)

    def test_leave_request_flow_and_sync(self):
        today = timezone.localdate()
        self.login_employee()

        req_res = self.client.post(
            '/api/leave-requests/',
            data=json.dumps({
                'employee_id': self.emp.id,
                'leave_type': 'Paid Leave',
                'start_date': today.strftime('%Y-%m-%d'),
                'end_date': (today + timedelta(days=2)).strftime('%Y-%m-%d'),
                'reason': 'Vacation',
            }),
            content_type='application/json',
        )
        self.assertEqual(req_res.status_code, 200)
        leave_id = req_res.json()['leave_id']

        # Employee cannot approve their own leave
        emp_approve = self.client.post(
            f'/api/leave-requests/{leave_id}/action/',
            data=json.dumps({'status': 'Approved'}),
            content_type='application/json',
        )
        self.assertEqual(emp_approve.status_code, 403)

        # Admin approves leave
        self.login_admin()
        action_res = self.client.post(
            f'/api/leave-requests/{leave_id}/action/',
            data=json.dumps({'status': 'Approved'}),
            content_type='application/json',
        )
        self.assertEqual(action_res.status_code, 200)

        self.emp.refresh_from_db()
        self.assertEqual(self.emp.status, 'On Leave')

        # Pre-approved leave starting today promotes employee status during stats sync
        LeaveRequest.objects.create(
            employee=self.emp2,
            leave_type='Sick Leave',
            start_date=today,
            end_date=today,
            reason='Flu',
            status='Approved',
        )
        self.client.get('/api/stats/')
        self.emp2.refresh_from_db()
        self.assertEqual(self.emp2.status, 'On Leave')

    def test_payroll_api(self):
        self.login_admin()
        response = self.client.get(f'/api/payroll/?employee_id={self.emp.id}')
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data['employee_id'], 'EMP001')
        self.assertGreater(data['net_pay'], 0)

    def test_change_password_api_admin_persists(self):
        self.login_admin()
        response = self.client.post(
            '/api/employees/0/change-password/',
            data=json.dumps({'old_password': '1234', 'new_password': 'newadminpass'}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)

        # Old password must no longer work, new password must succeed
        self.assertEqual(self.login_admin('1234').status_code, 400)
        self.assertEqual(self.login_admin('newadminpass').status_code, 200)

    def test_change_password_api_employee_hashed(self):
        self.login_employee()
        response = self.client.post(
            f'/api/employees/{self.emp.id}/change-password/',
            data=json.dumps({'old_password': 'password123', 'new_password': 'newemppass'}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)
        self.emp.refresh_from_db()
        self.assertTrue(self.emp.check_password('newemppass'))
        self.assertFalse(self.emp.check_password('password123'))
        self.assertNotEqual(self.emp.password, 'newemppass')

    def test_settings_persistence_api(self):
        self.login_admin()
        res = self.client.post(
            '/api/settings/',
            data=json.dumps({'timezone': 'UTC', 'shift_start': '08:30', 'grace_period': 10}),
            content_type='application/json',
        )
        self.assertEqual(res.status_code, 200)
        get_res = self.client.get('/api/settings/')
        self.assertEqual(get_res.status_code, 200)
        self.assertEqual(get_res.json()['timezone'], 'UTC')
        self.assertEqual(get_res.json()['shift_start'], '08:30')
        self.assertEqual(get_res.json()['grace_period'], 10)

    def test_career_crud_and_detail_get(self):
        self.login_admin()
        c_res = self.client.post(
            '/api/careers/',
            data=json.dumps({'title': 'QA Engineer', 'department_id': self.dept.id, 'experience': '2-4 Years', 'status': 'Active'}),
            content_type='application/json',
        )
        self.assertEqual(c_res.status_code, 201)
        cid = c_res.json()['career']['id']

        self.assertEqual(self.client.get(f'/api/careers/{cid}/').status_code, 200)
        self.assertEqual(
            self.client.put(
                f'/api/careers/{cid}/',
                data=json.dumps({'title': 'Lead QA', 'status': 'Paused'}),
                content_type='application/json',
            ).status_code,
            200,
        )
        self.assertEqual(self.client.delete(f'/api/careers/{cid}/').status_code, 200)

    def test_leave_validation_past_end_before_start_overlap_and_quota(self):
        today = timezone.localdate()
        self.login_employee()

        res_past = self.client.post(
            '/api/leave-requests/',
            data=json.dumps({
                'employee_id': self.emp.id,
                'leave_type': 'Paid Leave',
                'start_date': (today - timedelta(days=1)).strftime('%Y-%m-%d'),
                'end_date': today.strftime('%Y-%m-%d'),
                'reason': 'Yesterday Vacation',
            }),
            content_type='application/json',
        )
        self.assertEqual(res_past.status_code, 400)

        res_order = self.client.post(
            '/api/leave-requests/',
            data=json.dumps({
                'employee_id': self.emp.id,
                'leave_type': 'Paid Leave',
                'start_date': (today + timedelta(days=2)).strftime('%Y-%m-%d'),
                'end_date': today.strftime('%Y-%m-%d'),
                'reason': 'Invalid dates',
            }),
            content_type='application/json',
        )
        self.assertEqual(res_order.status_code, 400)

        res_empty = self.client.post(
            '/api/leave-requests/',
            data=json.dumps({
                'employee_id': self.emp.id,
                'leave_type': '',
                'start_date': today.strftime('%Y-%m-%d'),
                'end_date': today.strftime('%Y-%m-%d'),
                'reason': '',
            }),
            content_type='application/json',
        )
        self.assertEqual(res_empty.status_code, 400)

        # Exceed annual Paid Leave quota (18 days)
        res_quota = self.client.post(
            '/api/leave-requests/',
            data=json.dumps({
                'employee_id': self.emp.id,
                'leave_type': 'Paid Leave',
                'start_date': today.strftime('%Y-%m-%d'),
                'end_date': (today + timedelta(days=20)).strftime('%Y-%m-%d'),
                'reason': 'Too long',
            }),
            content_type='application/json',
        )
        self.assertEqual(res_quota.status_code, 400)

    def test_clock_in_while_on_leave_fails(self):
        self.emp.status = 'On Leave'
        self.emp.save()
        self.login_employee()

        response = self.client.post(
            '/api/attendance/clock/',
            data=json.dumps({'employee_id': self.emp.id, 'action': 'clock_in'}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn('Cannot clock in/out while on leave.', response.json()['message'])

    def test_revoke_and_withdraw_leave_requests(self):
        today = timezone.localdate()
        approved_leave = LeaveRequest.objects.create(
            employee=self.emp,
            leave_type='Paid Leave',
            start_date=today,
            end_date=today,
            reason='Sample Leave',
            status='Approved',
        )
        self.emp.status = 'On Leave'
        self.emp.save()

        self.login_admin()
        response = self.client.post(
            f'/api/leave-requests/{approved_leave.id}/action/',
            data=json.dumps({'status': 'Rejected'}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)
        self.emp.refresh_from_db()
        self.assertEqual(self.emp.status, 'Active')

        # Withdraw pending leave succeeds; withdraw rejected/approved fails
        pending_leave = LeaveRequest.objects.create(
            employee=self.emp,
            leave_type='Paid Leave',
            start_date=today + timedelta(days=1),
            end_date=today + timedelta(days=1),
            reason='Pending Leave',
            status='Pending',
        )
        self.login_employee()
        self.assertEqual(self.client.delete(f'/api/leave-requests/{pending_leave.id}/action/').status_code, 200)
        self.assertFalse(LeaveRequest.objects.filter(id=pending_leave.id).exists())
        self.assertEqual(self.client.delete(f'/api/leave-requests/{approved_leave.id}/action/').status_code, 400)

    def test_audit_logs_admin_only_and_records_all_actions(self):
        # Unauthenticated rejected (401)
        self.assertEqual(self.client.get('/api/audit-logs/').status_code, 401)

        # Employee performs login, clock in, and is blocked from viewing /api/audit-logs/ (403)
        self.login_employee()
        self.client.post(
            '/api/attendance/clock/',
            data=json.dumps({'employee_id': self.emp.id, 'action': 'clock_in'}),
            content_type='application/json',
        )
        self.assertEqual(self.client.get('/api/audit-logs/').status_code, 403)
        self.client.post('/api/logout/')

        # Failed login also recorded
        self.login_admin('wrongpass')

        # Admin logs in and views audit logs with filters
        self.login_admin()
        self.client.get(f'/api/payroll/?employee_id={self.emp.id}')
        self.client.post(
            '/api/careers/',
            data=json.dumps({'title': 'Security Analyst', 'department_id': self.dept.id, 'experience': '2-4 Years', 'status': 'Active'}),
            content_type='application/json',
        )

        res = self.client.get('/api/audit-logs/')
        self.assertEqual(res.status_code, 200)
        logs = res.json()['logs']
        actions = {l['action'] for l in logs}
        self.assertIn('LOGIN', actions)
        self.assertIn('LOGIN_FAILED', actions)
        self.assertIn('LOGOUT', actions)
        self.assertIn('CLOCK_IN', actions)
        self.assertIn('GENERATE_PAYSLIP', actions)
        self.assertIn('CREATE_CAREER', actions)

        # Filter by module and status
        res_failed = self.client.get('/api/audit-logs/?module=Auth&status=Failed')
        self.assertEqual(res_failed.status_code, 200)
        self.assertTrue(all(l['status'] == 'Failed' and l['module'] == 'Auth' for l in res_failed.json()['logs']))

        # Unsupported method returns 405
        self.assertEqual(self.client.post('/api/audit-logs/').status_code, 405)

    def test_simultaneous_multi_tab_admin_and_employee_sessions(self):
        # Simulate two tabs in the SAME browser (same Client cookie jar) using X-Tab-Auth + X-HRMS-Token
        admin_login = self.client.post(
            '/api/login/',
            data=json.dumps({'email': 'admin@hrms.com', 'password': '1234'}),
            content_type='application/json',
            HTTP_X_TAB_AUTH='1',
        )
        self.assertEqual(admin_login.status_code, 200)
        admin_token = admin_login.json()['token']

        # Brand new Tab 2 with no token yet must NOT inherit Tab 1's session
        tab2_no_token = self.client.get('/api/me/', HTTP_X_TAB_AUTH='1')
        self.assertEqual(tab2_no_token.status_code, 401)

        # Tab 2 logs in as Employee in the same browser
        emp_login = self.client.post(
            '/api/login/',
            data=json.dumps({'email': 'tony@stark.com', 'password': 'password123'}),
            content_type='application/json',
            HTTP_X_TAB_AUTH='1',
        )
        self.assertEqual(emp_login.status_code, 200)
        emp_token = emp_login.json()['token']

        # Both tabs work simultaneously with their own roles
        tab1_me = self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token)
        tab2_me = self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=emp_token)
        self.assertEqual(tab1_me.json()['role'], 'admin')
        self.assertEqual(tab2_me.json()['role'], 'employee')

        self.assertEqual(self.client.get('/api/employees/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token).status_code, 200)
        self.assertEqual(self.client.get('/api/employees/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=emp_token).status_code, 403)
        self.assertEqual(self.client.get('/api/audit-logs/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token).status_code, 200)
        self.assertEqual(self.client.get('/api/audit-logs/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=emp_token).status_code, 403)

        # Tampered token rejected
        self.assertEqual(self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token + 'tamper').status_code, 401)

        # Logging out Tab 2 does not break Tab 1
        self.assertEqual(self.client.post('/api/logout/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=emp_token).status_code, 200)
        self.assertEqual(self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token).status_code, 200)

        # Changing password invalidates old token and returns refreshed valid token
        pw_res = self.client.post(
            '/api/employees/0/change-password/',
            data=json.dumps({'old_password': '1234', 'new_password': 'newadminpass'}),
            content_type='application/json',
            HTTP_X_TAB_AUTH='1',
            HTTP_X_HRMS_TOKEN=admin_token,
        )
        self.assertEqual(pw_res.status_code, 200)
        refreshed_admin_token = pw_res.json()['token']
        self.assertEqual(self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=admin_token).status_code, 401)
        self.assertEqual(self.client.get('/api/me/', HTTP_X_TAB_AUTH='1', HTTP_X_HRMS_TOKEN=refreshed_admin_token).status_code, 200)
