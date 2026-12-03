from datetime import time
import os
from django.contrib.auth.hashers import check_password as django_check_password, identify_hasher, make_password
from django.db import models


class Department(models.Model):
    name = models.CharField(max_length=100)
    description = models.TextField(blank=True, null=True)

    def __str__(self):
        return self.name


class Shift(models.Model):
    name = models.CharField(max_length=100)
    start_time = models.TimeField()
    end_time = models.TimeField()
    grace_period = models.IntegerField(default=5) # minutes

    def __str__(self):
        return f"{self.name} ({self.start_time.strftime('%H:%M')} - {self.end_time.strftime('%H:%M')})"


class SystemConfig(models.Model):
    org_name = models.CharField(max_length=150, default='Smart HRMS')
    timezone = models.CharField(max_length=64, default='Asia/Kolkata')
    default_shift_start = models.TimeField(default=time(9, 0))
    default_grace_period = models.IntegerField(default=5)
    admin_email = models.EmailField(default='admin@hrms.com')
    admin_password = models.CharField(max_length=128, blank=True, default='')

    def set_admin_password(self, raw_password):
        self.admin_password = make_password(raw_password)

    def check_admin_password(self, raw_password):
        if not self.admin_password:
            return raw_password == '1234'
        return django_check_password(raw_password, self.admin_password)

    @classmethod
    def get_solo(cls):
        obj, created = cls.objects.get_or_create(pk=1)
        if created or not obj.admin_password:
            obj.admin_password = make_password('1234')
            obj.save(update_fields=['admin_password'])
        return obj

    def __str__(self):
        return f"{self.org_name} Config"


class Employee(models.Model):
    STATUS_CHOICES = [
        ('Active', 'Active'),
        ('On Leave', 'On Leave'),
        ('Remote', 'Remote'),
        ('Inactive', 'Inactive'),
        ('Remove Employee', 'Remove Employee'),
    ]

    employee_id = models.CharField(max_length=20, unique=True)
    first_name = models.CharField(max_length=100)
    last_name = models.CharField(max_length=100)
    email = models.EmailField(unique=True)
    phone = models.CharField(max_length=20, blank=True, null=True)
    department = models.ForeignKey(Department, on_delete=models.SET_NULL, null=True, blank=True, related_name='employees')
    shift = models.ForeignKey(Shift, on_delete=models.SET_NULL, null=True, blank=True, related_name='employees')
    role = models.CharField(max_length=100)
    salary = models.DecimalField(max_digits=12, decimal_places=2)
    date_joined = models.DateField()
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Active')
    bio = models.TextField(blank=True, null=True)
    password = models.CharField(max_length=128, blank=True, null=True)

    def set_password(self, raw_password):
        self.password = make_password(raw_password)

    def check_password(self, raw_password):
        if not raw_password:
            return False
        if not self.password:
            return raw_password.upper() == self.employee_id.upper()
        try:
            identify_hasher(self.password)
            return django_check_password(raw_password, self.password)
        except ValueError:
            # Support legacy plaintext records and upgrade to hashed password when DB is persistent
            if raw_password == self.password:
                is_ephemeral_vercel = bool(os.environ.get('VERCEL') and not os.environ.get('DATABASE_URL'))
                if not is_ephemeral_vercel:
                    self.password = make_password(raw_password)
                    self.save(update_fields=['password'])
                return True
            return False

    def __str__(self):
        return f"{self.first_name} {self.last_name} ({self.employee_id})"

class LeaveRequest(models.Model):
    LEAVE_TYPE_CHOICES = [
        ('Paid Leave', 'Paid Leave'),
        ('Sick Leave', 'Sick Leave'),
        ('Parental Leave', 'Parental Leave'),
        ('Unpaid Leave', 'Unpaid Leave'),
    ]
    STATUS_CHOICES = [
        ('Pending', 'Pending'),
        ('Approved', 'Approved'),
        ('Rejected', 'Rejected'),
    ]

    employee = models.ForeignKey(Employee, on_delete=models.CASCADE, related_name='leave_requests')
    leave_type = models.CharField(max_length=30, choices=LEAVE_TYPE_CHOICES)
    start_date = models.DateField()
    end_date = models.DateField()
    reason = models.TextField()
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Pending')
    applied_on = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"{self.employee.first_name} - {self.leave_type} ({self.status})"

class Attendance(models.Model):
    STATUS_CHOICES = [
        ('Present', 'Present'),
        ('Late', 'Late'),
        ('Absent', 'Absent'),
        ('On Leave', 'On Leave'),
    ]

    employee = models.ForeignKey(Employee, on_delete=models.CASCADE, related_name='attendance_records')
    date = models.DateField()
    clock_in = models.TimeField()
    clock_out = models.TimeField(null=True, blank=True)
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Present')

    class Meta:
        unique_together = ('employee', 'date')

    def __str__(self):
        return f"{self.employee.first_name} - {self.date} ({self.status})"

class Career(models.Model):
    STATUS_CHOICES = [
        ('Active', 'Active'),
        ('Paused', 'Paused'),
        ('Closed', 'Closed'),
    ]

    title = models.CharField(max_length=150)
    department = models.ForeignKey(Department, on_delete=models.SET_NULL, null=True, blank=True, related_name='careers')
    experience = models.CharField(max_length=50, default='0-2 Years')
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default='Active')
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return f"{self.title} - {self.status}"


class AuditLog(models.Model):
    actor_name = models.CharField(max_length=150)
    actor_role = models.CharField(max_length=20, default='system')
    actor_email = models.EmailField(blank=True, default='')
    action = models.CharField(max_length=60)
    module = models.CharField(max_length=40)
    target = models.CharField(max_length=150, blank=True, default='')
    details = models.TextField(blank=True, default='')
    ip_address = models.CharField(max_length=45, blank=True, default='')
    status = models.CharField(max_length=20, default='Success')
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at', '-id']

    def __str__(self):
        return f"[{self.module}] {self.actor_name} - {self.action} ({self.status})"
