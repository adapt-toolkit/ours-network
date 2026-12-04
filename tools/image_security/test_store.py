import unittest
from check_store import require_store


class StoreTest(unittest.TestCase):
    def test_only_explicit_classic_store_is_supported(self):
        classic = {'Driver': 'overlay2', 'DriverStatus': [['Backing Filesystem', 'extfs']]}
        require_store(classic, 'unix:///run/isolated-docker.sock')
        for info, host in [
            ({'Driver': 'overlayfs', 'DriverStatus': [['driver-type', 'io.containerd.snapshotter.v1']]}, 'unix:///run/docker.sock'),
            ({**classic, 'DriverStatus': [['driver-type', 'io.containerd.snapshotter.v1']]}, 'unix:///run/docker.sock'),
            ({**classic, 'DriverStatus': None}, 'unix:///run/docker.sock'),
            (classic, None), (classic, ''), (classic, 'tcp://127.0.0.1:2375'),
        ]:
            with self.subTest(info=info, host=host), self.assertRaises(ValueError):
                require_store(info, host)
