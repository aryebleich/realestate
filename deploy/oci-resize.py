#!/usr/bin/env python3
"""Keep the website's Ampere server at its share of the Always Free allowance.

The Oracle account also runs other servers, and all Ampere (A1.Flex) servers
together get 4 OCPUs / 24 GB for free. This sets THIS server (the one the
deploy just updated, found from its own metadata) to TARGET_OCPUS /
TARGET_MEMORY_GB. It only ever lowers a server: it never asks for more than the
server has, never more than the free allowance, and never touches any other
server. The change restarts the server (a few minutes).

Inputs (environment): OCI_USER_OCID, OCI_TENANCY_OCID, OCI_FINGERPRINT,
OCI_PRIVATE_KEY, OCI_REGION, INSTANCE_ID, CURRENT_SHAPE, CURRENT_OCPUS,
CURRENT_MEMORY_GB, TARGET_OCPUS, TARGET_MEMORY_GB.
Prints no OCIDs, keys or addresses: the workflow log is public.
Exit codes: 0 nothing to do, 10 resize requested, 1/2 error.
"""
import os
import sys

FREE_OCPUS, FREE_MEMORY_GB = 4, 24


def main():
    shape = os.environ.get("CURRENT_SHAPE", "")
    cur_o, cur_m = float(os.environ["CURRENT_OCPUS"]), float(os.environ["CURRENT_MEMORY_GB"])
    want_o, want_m = float(os.environ["TARGET_OCPUS"]), float(os.environ["TARGET_MEMORY_GB"])
    if shape != "VM.Standard.A1.Flex":
        print(f"Server shape is {shape}; only Ampere A1.Flex servers can be resized in place. Nothing changed.")
        return 0
    if not (0 < want_o <= FREE_OCPUS and 0 < want_m <= FREE_MEMORY_GB):
        print("Target size is outside the free allowance; refusing.", file=sys.stderr)
        return 2
    if want_o > cur_o or want_m > cur_m:
        print(f"Target {want_o:g} OCPU / {want_m:g} GB is larger than the current {cur_o:g} / {cur_m:g}; this script only lowers. Nothing changed.")
        return 0
    if want_o == cur_o and want_m == cur_m:
        print(f"Server is already {cur_o:g} OCPU / {cur_m:g} GB.")
        return 0

    import oci
    config = {
        "user": os.environ["OCI_USER_OCID"].strip(),
        "tenancy": os.environ["OCI_TENANCY_OCID"].strip(),
        "fingerprint": os.environ["OCI_FINGERPRINT"].strip(),
        "key_content": os.environ["OCI_PRIVATE_KEY"].replace("\r", "").strip() + "\n",
        "region": os.environ["OCI_REGION"].strip(),
    }
    try:
        oci.config.validate_config(config)
    except Exception as err:  # noqa: BLE001 - names the bad field only
        print(f"OCI settings are invalid: {type(err).__name__}", file=sys.stderr)
        return 1
    compute = oci.core.ComputeClient(config)
    try:
        compute.update_instance(
            os.environ["INSTANCE_ID"],
            oci.core.models.UpdateInstanceDetails(
                shape_config=oci.core.models.UpdateInstanceShapeConfigDetails(ocpus=want_o, memory_in_gbs=want_m)
            ),
        )
    except oci.exceptions.ServiceError as err:
        print(f"Oracle refused the resize: {err.status} {err.code}", file=sys.stderr)
        return 1
    print(f"Resizing from {cur_o:g} OCPU / {cur_m:g} GB to {want_o:g} OCPU / {want_m:g} GB; the server restarts.")
    return 10


if __name__ == "__main__":
    sys.exit(main())
