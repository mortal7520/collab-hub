"""Shared task-environment error contract."""

class Failure(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
