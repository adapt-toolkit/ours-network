import unittest
from unittest.mock import patch, MagicMock
from coverage import collect_coverage

class OursCoverageTest(unittest.TestCase):
    def fixture(self):
        return {'Results': [
            {'Class':'os-pkgs','Packages':[{'Name':'libc6','Version':'1'}]},
            {'Class':'lang-pkgs','Type':'node-pkg','Packages':[
                {'Name':'@ours.network/'+n,'Version':'1'} for n in ('sdk','cli','daemon')]}]}
    @patch('coverage.subprocess.check_output', return_value=b'{"node":"24","nodeSha256":"abc","native":[{}]}')
    def test_requires_actual_role_inventory(self, mocked):
        report=self.fixture(); candidate={'platform':'linux/amd64','id':'sha256:test'}
        self.assertFalse(collect_coverage('runtime-daemon',candidate,report,MagicMock())['errors'])
        self.assertTrue(collect_coverage('runtime-server',candidate,report,MagicMock())['errors'])
        self.assertTrue(collect_coverage('unknown',candidate,report,MagicMock())['errors'])
        self.assertTrue(collect_coverage('runtime-daemon',candidate,{'Results':[]},MagicMock())['errors'])
        self.assertTrue(collect_coverage('runtime-daemon',candidate,report,None,archive_bound=False)['errors'])
    def test_unsupported_platform_does_not_pass(self):
        self.assertTrue(collect_coverage('runtime-daemon',{'platform':'linux/arm64'},self.fixture(),None)['errors'])
