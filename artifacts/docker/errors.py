"""Application errors safe to return to clients."""
class HubError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status
