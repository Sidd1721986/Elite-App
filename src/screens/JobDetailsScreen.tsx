import * as React from 'react';
import { View, ScrollView, StyleSheet, Alert } from 'react-native';
import { Text, Card, Button, Avatar, Divider, Chip, Surface, IconButton, ProgressBar, TextInput, Menu, Portal, Dialog } from 'react-native-paper';
import { useJobs } from '../context/JobContext';
import { useAuth } from '../context/AuthContext';
import { jobService } from '../services/jobService';
import { launchImageLibrary, launchCamera } from 'react-native-image-picker';
import DocumentPicker, { types } from 'react-native-document-picker';
import { RouteProp, useRoute, useNavigation, NavigationProp } from '@react-navigation/native';
import { RootStackParamList, JobStatus } from '../types/types';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { openExternalUrl } from '../utils/openExternalUrl';

import { JobHeaderCard } from './jobs/JobHeaderCard';
import { JobNotesSection } from './jobs/JobNotesSection';
import { JobAttachmentsSection } from './jobs/JobAttachmentsSection';
import { JobContactSection } from './jobs/JobContactSection';

type JobDetailsRouteProp = RouteProp<RootStackParamList, 'JobDetails'>;

/** Admin may force Completed when a vendor is assigned but has not finalized (matches server rules). */
function adminMayMarkVendorJobComplete(job: { vendorId?: string; status?: string }): boolean {
    if (!job?.vendorId) {return false;}
    const s = (job.status || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!s) {return false;}
    const blocked = new Set([
        'completed',
        'invoiced',
        'invoicerequested',
        'submitted',
        'expired',
    ]);
    if (blocked.has(s)) {return false;}
    const eligible = new Set(['assigned', 'sale', 'followup', 'accepted', 'reachedout', 'apptset']);
    return eligible.has(s);
}

const ALL_LIFECYCLE_STAGES: Array<{ status: string; label: string; icon: string; color: string; desc: string }> = [
    { status: JobStatus.SUBMITTED, label: 'Submitted', icon: 'send-circle-outline', color: '#6366F1', desc: 'Initial homeowner submission' },
    { status: JobStatus.ASSIGNED, label: 'Assigned', icon: 'account-arrow-right-outline', color: '#8B5CF6', desc: 'Dispatched to vendor' },
    { status: JobStatus.ACCEPTED, label: 'Accepted', icon: 'check-circle-outline', color: '#3B82F6', desc: 'Vendor accepted lead' },
    { status: 'ReachedOut', label: 'Reached Out', icon: 'phone-outgoing-outline', color: '#F59E0B', desc: 'Vendor contacted homeowner' },
    { status: 'ApptSet', label: 'Appointment Set', icon: 'calendar-check-outline', color: '#EC4899', desc: 'On-site estimate booked' },
    { status: JobStatus.SALE, label: 'Sale Confirmed', icon: 'currency-usd', color: '#10B981', desc: 'Contract agreed & start date set' },
    { status: 'FollowUp', label: 'Follow Up', icon: 'refresh', color: '#EAB308', desc: 'Pending quote decision' },
    { status: JobStatus.COMPLETED, label: 'Completed', icon: 'flag-checkered', color: '#059669', desc: 'Work finished on-site' },
    { status: JobStatus.INVOICE_REQUESTED, label: 'Invoice Requested', icon: 'file-document-edit-outline', color: '#F97316', desc: 'Waiting for vendor invoice doc' },
    { status: JobStatus.INVOICED, label: 'Invoiced', icon: 'file-check-outline', color: '#0F172A', desc: 'Ready for customer billing' },
];

const getStatusStyle = (status: string) => {
    switch (status) {
        case JobStatus.SUBMITTED: return { color: '#6366F1', bg: '#EEF2FF', icon: 'send-circle-outline' };
        case JobStatus.ASSIGNED: return { color: '#8B5CF6', bg: '#F5F3FF', icon: 'account-arrow-right-outline' };
        case JobStatus.ACCEPTED: return { color: '#3B82F6', bg: '#EFF6FF', icon: 'check-circle-outline' };
        case 'ReachedOut': return { color: '#F59E0B', bg: '#FFFBEB', icon: 'phone-outgoing-outline' };
        case 'ApptSet': return { color: '#EC4899', bg: '#FDF2F8', icon: 'calendar-check-outline' };
        case JobStatus.SALE: return { color: '#10B981', bg: '#ECFDF5', icon: 'currency-usd' };
        case JobStatus.COMPLETED: return { color: '#059669', bg: '#ECFDF5', icon: 'flag-checkered' };
        case JobStatus.INVOICE_REQUESTED: return { color: '#F97316', bg: '#FFF7ED', icon: 'file-document-edit-outline' };
        case JobStatus.INVOICED: return { color: '#0F172A', bg: '#F1F5F9', icon: 'file-check-outline' };
        default: return { color: '#64748B', bg: '#F1F5F9', icon: 'help-circle-outline' };
    }
};

const JobDetailsScreen: React.FC = () => {
    const route = useRoute<JobDetailsRouteProp>();
    const navigation = useNavigation<NavigationProp<RootStackParamList>>();
    const insets = useSafeAreaInsets();
    const { getJobById, updateJob, acceptJob, completeSale, reachOut, setAppointment, completeJob, requestInvoice, uploadInvoice, sendInvoice, addJobPhotos, removeJobPhoto } = useJobs();
    const { user } = useAuth();
    const jobId = route.params?.jobId;

    const [notes, setNotes] = React.useState<any[]>([]);
    const [noteContent, setNoteContent] = React.useState('');
    const [invoiceUrl, setInvoiceUrl] = React.useState('');
    const [newPhotoUrl, setNewPhotoUrl] = React.useState('');
    const [showPhotoInput, setShowPhotoInput] = React.useState(false);
    const [showAddPhotoMenu, setShowAddPhotoMenu] = React.useState(false);
    const [isDeletingPhoto, setIsDeletingPhoto] = React.useState<string | null>(null);
    const [isUploading, setIsUploading] = React.useState(false);
    const [uploadProgress, setUploadProgress] = React.useState(0);
    const [isProcessing, setIsProcessing] = React.useState(false);

    // "Mark as Sale" dialog — collects the REAL contract amount + work start date
    // (previously both were hardcoded to $1,500 / today, corrupting all revenue reporting).
    const [saleDialogVisible, setSaleDialogVisible] = React.useState(false);
    const [saleAmount, setSaleAmount] = React.useState('');
    const [saleStartDate, setSaleStartDate] = React.useState('');

    // Admin-only override of the amount the customer is invoiced / pays.
    const [amountDialogVisible, setAmountDialogVisible] = React.useState(false);
    const [amountValue, setAmountValue] = React.useState('');

    // Admin-only stage progression / override modal
    const [stageDialogVisible, setStageDialogVisible] = React.useState(false);

    // Surface action failures to the user instead of swallowing them in console.error
    // (previously a failed accept/reach-out/appointment/invoice left the spinner stopped
    // and the screen unchanged, so vendors just re-tapped into stuck jobs).
    const showError = (e: any, fallback = 'Something went wrong. Please try again.') =>
        Alert.alert('Action failed', e?.message || fallback);

    const openSaleDialog = () => {
        setSaleAmount('');
        setSaleStartDate(new Date().toISOString().slice(0, 10)); // YYYY-MM-DD, editable
        setSaleDialogVisible(true);
    };

    const submitSale = async () => {
        const amount = parseFloat(saleAmount);
        if (!Number.isFinite(amount) || amount <= 0) {
            Alert.alert('Invalid amount', 'Please enter the contract amount (a number greater than 0).');
            return;
        }
        const parsedDate = new Date(saleStartDate);
        if (isNaN(parsedDate.getTime())) {
            Alert.alert('Invalid date', 'Please enter the work start date as YYYY-MM-DD.');
            return;
        }
        if (!job) { return; }
        setSaleDialogVisible(false);
        setIsProcessing(true);
        try {
            await completeSale(job.id, {
                scopeOfWork: job.description,
                contractAmount: amount,
                workStartDate: parsedDate.toISOString(),
            });
        } catch (e: any) {
            Alert.alert('Could not record sale', e?.message || 'Something went wrong. Please try again.');
        } finally {
            setIsProcessing(false);
        }
    };

    const handleAdminChangeStage = async (newStatus: string) => {
        if (!job || job.status.toLowerCase().replace(/\s+/g, '') === newStatus.toLowerCase().replace(/\s+/g, '')) {
            setStageDialogVisible(false);
            return;
        }

        setStageDialogVisible(false);

        if (newStatus === JobStatus.COMPLETED) {
            Alert.alert(
                'Mark Job Complete',
                'Move this job to Completed status?',
                [
                    { text: 'Cancel', style: 'cancel' },
                    {
                        text: 'Complete Job',
                        style: 'default',
                        onPress: async () => {
                            setIsProcessing(true);
                            try {
                                await completeJob(job.id, []);
                                Alert.alert('Success', 'Job has been marked as Completed.');
                            } catch (e) {
                                showError(e, 'Could not mark job complete.');
                            } finally {
                                setIsProcessing(false);
                            }
                        },
                    },
                ]
            );
            return;
        }

        setIsProcessing(true);
        try {
            await updateJob(job.id, { status: newStatus });
            Alert.alert('Stage Updated', `Job stage moved to ${newStatus}.`);
        } catch (e) {
            showError(e, `Could not change stage to ${newStatus}.`);
        } finally {
            setIsProcessing(false);
        }
    };

    const job = jobId ? getJobById(jobId) : undefined;

    React.useEffect(() => {
        if (user?.role === 'Vendor') {
            setShowAddPhotoMenu(false);
            setShowPhotoInput(false);
        }
    }, [user?.role]);

    const fetchNotes = React.useCallback(async () => {
        if (!jobId) {return;}
        try {
            const fetchedNotes = await jobService.getNotes(jobId);
            setNotes(Array.isArray(fetchedNotes) ? fetchedNotes : []);
        } catch (error) {
            if (__DEV__) {console.error('Error fetching notes:', error);}
            setNotes([]);
        }
    }, [jobId]);

    React.useEffect(() => {
        if (jobId) {fetchNotes();}
    }, [fetchNotes, jobId]);

    const statusStyle = React.useMemo(() => getStatusStyle(job?.status ?? ''), [job?.status]);

    if (!jobId) {
        return (
            <View style={styles.centered}>
                <Text variant="headlineSmall" style={{ fontWeight: '900' }}>Missing job</Text>
                <Button mode="contained" onPress={() => navigation.goBack()} style={{ marginTop: 24, borderRadius: 12 }}>
                    Go Back
                </Button>
            </View>
        );
    }

    if (!job) {
        return (
            <View style={styles.centered}>
                <Avatar.Icon size={80} icon="alert-circle-outline" style={{ backgroundColor: '#FEF2F2' }} color="#EF4444" />
                <Text variant="headlineSmall" style={{ marginTop: 16, fontWeight: '900' }}>Job not found</Text>
                <Button mode="contained" onPress={() => navigation.goBack()} style={{ marginTop: 24, borderRadius: 12 }}>
                    Go Back
                </Button>
            </View>
        );
    }



    const handleAddNote = async () => {
        if (!noteContent.trim() || isProcessing) {return;}
        setIsProcessing(true);
        try {
            await jobService.addNote(jobId, noteContent.trim());
            setNoteContent('');
            await fetchNotes();
        } catch (error) {
            if (__DEV__) {console.error('Error adding note:', error);}
            showError(error, 'Could not add note. Please try again.');
        } finally {
            setIsProcessing(false);
        }
    };

    const handlePhotoUpload = async (type: 'camera' | 'library') => {
        if (user?.role === 'Vendor') {return;}
        setShowAddPhotoMenu(false);
        const options = {
            mediaType: 'photo' as const,
            quality: 0.8 as const,
        };

        try {
            // Picker inside the try: an OS permission denial or native module throw was
            // previously an unhandled rejection with no user feedback.
            const result = type === 'camera'
                ? await launchCamera(options)
                : await launchImageLibrary(options);

            if (result.assets && result.assets[0]) {
                const asset = result.assets[0];
                setIsUploading(true);
                setUploadProgress(0.3);

                const fileToUpload = {
                    uri: asset.uri,
                    type: asset.type || 'image/jpeg',
                    name: asset.fileName || 'upload.jpg',
                };

                const uploadResult = await jobService.uploadFile(fileToUpload);
                if (uploadResult && uploadResult.url) {
                    setUploadProgress(0.8);
                    await addJobPhotos(job.id, [uploadResult.url]);
                    setUploadProgress(1);
                }
            }
        } catch (error) {
            if (__DEV__) {console.error('Photo upload failed:', error);}
            showError(error, 'Could not upload the photo. Please try again.');
        } finally {
            setIsUploading(false);
            setUploadProgress(0);
        }
    };

    const handleDeletePhoto = async (photoUrl: string) => {
        if (user?.role === 'Vendor') {return;}
        setIsDeletingPhoto(photoUrl);
        try {
            await removeJobPhoto(job.id, photoUrl);
        } catch (error) {
            if (__DEV__) {console.error('Error deleting photo:', error);}
            showError(error, 'Could not delete the photo. Please try again.');
        } finally {
            setIsDeletingPhoto(null);
        }
    };

    const handlePickDocument = async () => {
        try {
            const result = await DocumentPicker.pickSingle({
                type: [types.pdf, types.images, types.doc, types.docx],
                copyTo: 'cachesDirectory',
            });

            setIsUploading(true);
            setUploadProgress(0.5);

            const fileToUpload = {
                uri: result.fileCopyUri || result.uri,
                type: result.type || 'application/pdf',
                name: result.name || 'document.pdf',
            };

            const uploadResult = await jobService.uploadFile(fileToUpload);
            if (uploadResult && uploadResult.url) {
                setUploadProgress(1);
                await uploadInvoice(job.id, uploadResult.url);
            }
        } catch (err) {
            if (DocumentPicker.isCancel(err)) {
                // User cancelled
            } else {
                if (__DEV__) {console.error('Document pick error:', err);}
                showError(err, 'Could not upload the document. Please try again.');
            }
        } finally {
            setIsUploading(false);
            setUploadProgress(0);
        }
    };

    /** Camera / gallery pick for the invoice section (uploads file then submits invoice URL). */
    const handleInvoiceImagePick = async (type: 'camera' | 'library') => {
        const options = {
            mediaType: 'photo' as const,
            quality: 0.8 as const,
        };
        try {
            // Picker inside the try — see handlePhotoUpload.
            const result =
                type === 'camera' ? await launchCamera(options) : await launchImageLibrary(options);

            if (!result.assets?.[0]) {return;}

            const asset = result.assets[0];
            setIsUploading(true);
            setUploadProgress(0.3);
            const fileToUpload = {
                uri: asset.uri,
                type: asset.type || 'image/jpeg',
                name: asset.fileName || 'invoice.jpg',
            };
            const uploadResult = await jobService.uploadFile(fileToUpload);
            if (uploadResult?.url) {
                setUploadProgress(0.8);
                await uploadInvoice(job.id, uploadResult.url);
                setUploadProgress(1);
            }
        } catch (error) {
            if (__DEV__) {console.error('Invoice image upload failed:', error);}
            showError(error, 'Could not upload the invoice image. Please try again.');
        } finally {
            setIsUploading(false);
            setUploadProgress(0);
        }
    };


    const openAmountDialog = () => {
        setAmountValue(job.contractAmount != null ? String(job.contractAmount) : '');
        setAmountDialogVisible(true);
    };

    const submitAmount = async () => {
        const amount = parseFloat(amountValue);
        if (!Number.isFinite(amount) || amount <= 0) {
            Alert.alert('Invalid amount', 'Enter an amount greater than 0.');
            return;
        }
        setAmountDialogVisible(false);
        setIsProcessing(true);
        try {
            await updateJob(job.id, { contractAmount: amount });
        } catch (e: any) {
            showError(e, 'Could not update the amount. Please try again.');
        } finally {
            setIsProcessing(false);
        }
    };

    const handleSendInvoice = async () => {
        setIsProcessing(true);
        try {
            const message = await sendInvoice(job.id);
            Alert.alert('Invoice sent', message);
        } catch (e: any) {
            showError(e, 'Could not send the invoice. Please try again.');
        } finally {
            setIsProcessing(false);
        }
    };

    const isAdmin = user?.role === 'Admin';
    const isCustomer = !isAdmin && user?.role !== 'Vendor';
    // Customer may pay once the work is done (or an invoice exists) and it isn't already paid.
    const PAYABLE_STATUSES = [JobStatus.COMPLETED, JobStatus.INVOICE_REQUESTED, JobStatus.INVOICED];
    const canPay = isCustomer
        && (job.contractAmount ?? 0) > 0
        && (job.paymentStatus ?? 'Unpaid') !== 'Paid'
        && PAYABLE_STATUSES.includes(job.status as JobStatus);

    return (
        <SafeAreaView style={styles.container} edges={['top']}>
            <ScrollView style={styles.container} showsVerticalScrollIndicator={false}>
                <View style={styles.topNav}>
                    <IconButton
                        icon="chevron-left"
                        mode="contained"
                        containerColor="#F1F5F9"
                        size={24}
                        onPress={() => navigation.goBack()}
                    />
                    <Text variant="titleMedium" style={styles.headerTitle}>Order Pipeline</Text>
                    <View style={{ width: 48 }} />
                </View>

                <View style={{ paddingHorizontal: 16, marginBottom: 16 }}>
                    <JobHeaderCard
                        job={job}
                        onEditAmount={openAmountDialog}
                        canEditAmount={isAdmin}
                        onChangeStage={() => setStageDialogVisible(true)}
                        canChangeStage={isAdmin}
                    />
                </View>

                {/* Admin: set / change the amount the customer is invoiced & pays */}
                {isAdmin && (
                    <View style={{ paddingHorizontal: 24, marginBottom: 32 }}>
                        <Text variant="titleMedium" style={styles.sectionTitle}>Invoice Amount</Text>
                        <Surface style={styles.contactCard} elevation={0}>
                            <View style={styles.contactRow}>
                                <Avatar.Icon size={48} icon="cash-multiple" style={{ backgroundColor: '#ECFDF5' }} color="#059669" />
                                <View style={styles.contactInfo}>
                                    <Text variant="titleMedium" style={styles.contactName}>
                                        {job.contractAmount != null ? `$${Number(job.contractAmount).toFixed(2)}` : 'Not set'}
                                    </Text>
                                    <Text variant="labelSmall" style={styles.contactType}>
                                        {(job.paymentStatus ?? 'Unpaid') === 'Paid' ? 'Paid — locked' : 'Amount the customer pays'}
                                    </Text>
                                </View>
                                <Button
                                    mode="outlined"
                                    icon="pencil-outline"
                                    disabled={isProcessing || (job.paymentStatus ?? 'Unpaid') === 'Paid'}
                                    onPress={openAmountDialog}
                                    style={{ borderRadius: 12 }}
                                >
                                    Edit
                                </Button>
                            </View>
                        </Surface>
                    </View>
                )}

                {/* Invoicing Section for Vendor */}
                {user?.role === 'Vendor' && job.status === JobStatus.INVOICE_REQUESTED && (
                    <View style={{ paddingHorizontal: 24, marginBottom: 32 }}>
                        <Text variant="titleMedium" style={styles.sectionTitle}>Submit Invoice Document</Text>
                        <Surface style={styles.invoiceUploadBox} elevation={0}>
                            {isUploading ? (
                                <View style={{ padding: 20, alignItems: 'center' }}>
                                    <ProgressBar progress={uploadProgress} color="#6366F1" style={{ width: '100%', height: 8, borderRadius: 4 }} />
                                    <Text variant="labelMedium" style={{ marginTop: 12, color: '#64748B' }}>Uploading invoice document...</Text>
                                </View>
                            ) : (
                                <View>
                                    <View style={{ flexDirection: 'row', gap: 12 }}>
                                        <Button
                                            mode="contained"
                                            style={{ flex: 1, borderRadius: 12, backgroundColor: '#6366F1' }}
                                            icon="camera"
                                            onPress={() => handleInvoiceImagePick('camera')}
                                        >
                                            Take Photo
                                        </Button>
                                        <Button
                                            mode="contained"
                                            style={{ flex: 1, borderRadius: 12, backgroundColor: '#0F172A' }}
                                            icon="file-image-outline"
                                            onPress={() => handleInvoiceImagePick('library')}
                                        >
                                            Gallery
                                        </Button>
                                    </View>
                                    <View style={{ marginTop: 12 }}>
                                        <Button
                                            mode="outlined"
                                            style={{ borderRadius: 12, borderColor: '#CBD5E1' }}
                                            icon="file-document-outline"
                                            onPress={handlePickDocument}
                                        >
                                            Browse Files (PDF/Docs)
                                        </Button>
                                    </View>
                                    <Divider style={{ marginVertical: 16 }} />
                                    <TextInput
                                        placeholder="Or paste external link..."
                                        value={invoiceUrl}
                                        onChangeText={setInvoiceUrl}
                                        mode="outlined"
                                        dense
                                        style={styles.noteInput}
                                        outlineColor="#E2E8F0"
                                        activeOutlineColor="#6366F1"
                                    />
                                    {invoiceUrl.trim().length > 0 && (
                                        <Button
                                            mode="text"
                                            onPress={async () => {
                                                const trimmed = invoiceUrl.trim();
                                                if (!/^https:\/\/\S+$/i.test(trimmed)) {
                                                    Alert.alert('Invalid link', 'Please enter a valid https:// document URL.');
                                                    return;
                                                }
                                                setIsProcessing(true);
                                                try {
                                                    await uploadInvoice(job.id, trimmed);
                                                    setInvoiceUrl('');
                                                } catch (e) { showError(e); }
                                                finally { setIsProcessing(false); }
                                            }}
                                        >
                                            Submit manual link
                                        </Button>
                                    )}
                                </View>
                            )}
                        </Surface>
                    </View>
                )}

                {/* View Invoice Section */}
                {job.invoiceDocumentUrl && (
                    <View style={{ paddingHorizontal: 24, marginBottom: 32 }}>
                        <Text variant="titleMedium" style={styles.sectionTitle}>Financial Documents</Text>
                        <Surface style={styles.contactCard} elevation={0}>
                            <View style={styles.contactRow}>
                                <Avatar.Icon size={48} icon="file-pdf-box" style={{ backgroundColor: '#FEF2F2' }} color="#EF4444" />
                                <View style={styles.contactInfo}>
                                    <Text variant="titleMedium" style={styles.contactName}>Job Invoice</Text>
                                    <Text variant="labelSmall" style={styles.contactType}>Document uploaded by vendor</Text>
                                </View>
                                <Button
                                    mode="outlined"
                                    icon="open-in-new"
                                    onPress={() => { if (job.invoiceDocumentUrl) { void openExternalUrl(job.invoiceDocumentUrl); } }}
                                    style={{ borderRadius: 12 }}
                                >
                                    View
                                </Button>
                            </View>
                            {isAdmin && (
                                <Button
                                    mode="contained"
                                    icon="email-fast-outline"
                                    loading={isProcessing}
                                    disabled={isProcessing}
                                    onPress={handleSendInvoice}
                                    style={{ borderRadius: 12, marginTop: 16, backgroundColor: '#6366F1' }}
                                    contentStyle={{ paddingVertical: 4 }}
                                >
                                    Send Invoice to Customer
                                </Button>
                            )}
                        </Surface>
                    </View>
                )}

                {/* Customer payment section — pay after the job is completed / invoiced. */}
                {canPay && (
                    <View style={{ paddingHorizontal: 24, marginBottom: 32 }}>
                        <Text variant="titleMedium" style={styles.sectionTitle}>Payment</Text>
                        <Surface style={styles.contactCard} elevation={0}>
                            <View style={styles.contactRow}>
                                <Avatar.Icon size={48} icon="credit-card-outline" style={{ backgroundColor: '#EEF2FF' }} color="#6366F1" />
                                <View style={styles.contactInfo}>
                                    <Text variant="titleMedium" style={styles.contactName}>
                                        Amount due: ${Number(job.contractAmount).toFixed(2)}
                                    </Text>
                                    <Text variant="labelSmall" style={styles.contactType}>Pay securely with Stripe</Text>
                                </View>
                            </View>
                            <Button
                                mode="contained"
                                icon="credit-card-outline"
                                onPress={() => navigation.navigate('Payment', { jobId: job.id })}
                                style={{ borderRadius: 12, marginTop: 16, backgroundColor: '#6366F1' }}
                                contentStyle={{ paddingVertical: 4 }}
                            >
                                Pay Now
                            </Button>
                        </Surface>
                    </View>
                )}

                <View style={styles.contentBody}>
                    {user?.role === 'Admin' && (!job.items || (Array.isArray(job.items) && job.items.some(i => i && !i.isAssigned))) && ![JobStatus.COMPLETED, JobStatus.INVOICE_REQUESTED, JobStatus.INVOICED].includes(job.status as JobStatus) && (
                        <View style={styles.section}>
                            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                                <Text variant="titleMedium" style={[styles.sectionTitle, { marginBottom: 0 }]}>
                                    Assign Work
                                </Text>
                                <Button
                                    mode="contained"
                                    compact
                                    onPress={() => (navigation as any).navigate('AssignVendor', { jobId: job.id })}
                                    style={{ borderRadius: 8 }}
                                >
                                    Split & Assign
                                </Button>
                            </View>
                            <Surface style={styles.infoCard} elevation={0}>
                                <Text variant="bodySmall" style={{ color: '#64748B' }}>
                                    You can split this request and assign different items to different specialized vendors.
                                </Text>
                            </Surface>
                        </View>
                    )}

                    {/* Child Jobs (Assignments) list for Parent Job */}
                    {job.childJobs && job.childJobs.length > 0 && (
                        <View style={styles.section}>
                            <Text variant="titleMedium" style={styles.sectionTitle}>Scope Assignments</Text>
                            {job.childJobs.map((child) => (
                                <Surface key={child.id} style={styles.assignmentCard} elevation={1}>
                                    <View style={styles.assignmentTop}>
                                        <Text variant="labelSmall" style={styles.assignmentId}>PART #{child.jobNumber}{child.jobSuffix}</Text>
                                        <Chip compact style={[styles.statusChip, { minHeight: 24, backgroundColor: getStatusStyle(child.status).bg }]} textStyle={{ fontSize: 10, color: getStatusStyle(child.status).color }}>
                                            {child.status}
                                        </Chip>
                                    </View>
                                    <Text variant="bodyMedium" style={styles.assignmentDesc}>{child.description}</Text>
                                    <Divider style={{ marginVertical: 8 }} />
                                    <View style={styles.assignmentBottom}>
                                        <View style={styles.vendorMiniLink}>
                                            <Avatar.Icon size={20} icon="account-hard-hat" style={{ backgroundColor: '#F1F5F9' }} color="#64748B" />
                                            <Text variant="labelMedium" style={{ marginLeft: 8, color: '#475569' }}>
                                                {child.vendor?.name || 'Unassigned'}
                                            </Text>
                                        </View>
                                        <Button
                                            mode="text"
                                            compact
                                            labelStyle={{ fontSize: 11 }}
                                            onPress={() => (navigation as any).navigate('JobDetails', { jobId: child.id })}
                                        >
                                            View Part
                                        </Button>
                                    </View>
                                </Surface>
                            ))}
                        </View>
                    )}

                    <View style={styles.section}>
                        <Text variant="titleMedium" style={styles.sectionTitle}>Scope of Work</Text>
                        <Card style={styles.descriptionCard} elevation={0}>
                            <Card.Content>
                                {Array.isArray(job.items) && job.items.length > 0 ? (
                                    <View style={{ marginBottom: 12 }}>
                                        {job.items.map((item, idx) => item && (
                                            <View key={item.id || idx} style={[styles.itemDetailRow, idx < job.items!.length - 1 && styles.itemSeparator]}>
                                                <View style={styles.itemTitleRow}>
                                                    <Text variant="titleSmall" style={styles.itemTitleText}>{item.title}</Text>
                                                    {item.isAssigned && (
                                                        <Chip compact style={{ minHeight: 24, backgroundColor: '#ECFDF5' }} textStyle={{ fontSize: 10, color: '#059669' }}>Assigned</Chip>
                                                    )}
                                                </View>
                                                <Text variant="bodyMedium" style={styles.itemDescriptionText}>{item.description}</Text>
                                            </View>
                                        ))}
                                    </View>
                                ) : (
                                    <>
                                        {job.services && job.services.length > 0 && (
                                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 16 }}>
                                                {job.services.map(s => (
                                                    <View key={s} style={{ backgroundColor: '#EEF2FF', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, borderWidth: 1, borderColor: '#DDE3FF' }}>
                                                        <Text style={{ fontSize: 11, color: '#6366F1', fontWeight: 'bold', textTransform: 'uppercase' }}>{s}</Text>
                                                    </View>
                                                ))}
                                            </View>
                                        )}
                                        <Text variant="bodyLarge" style={styles.descriptionText}>
                                            {job.description}
                                        </Text>
                                    </>
                                )}

                                {job.otherDetails && (
                                    <View style={styles.otherDetailsBox}>
                                        <Text variant="labelSmall" style={styles.subLabel}>ADDITIONAL NOTES</Text>
                                        <Text variant="bodyMedium" style={{ color: '#475569' }}>{job.otherDetails}</Text>
                                    </View>
                                )}

                                {job.dimensions ? (
                                    <View style={styles.dimensionsBox}>
                                        <View style={styles.dimensionsTitleRow}>
                                            <Avatar.Icon size={20} icon="ruler-square" style={{ backgroundColor: '#EEF2FF' }} color="#6366F1" />
                                            <Text variant="labelSmall" style={styles.dimensionsSubLabel}>DIMENSIONS & MEASUREMENTS</Text>
                                        </View>
                                        <Text variant="bodyMedium" style={styles.dimensionsContentText}>{job.dimensions}</Text>
                                    </View>
                                ) : null}
                            </Card.Content>
                        </Card>
                    </View>

                    {/* Attachments Section */}
                    <JobAttachmentsSection
                        photos={job.photos}
                        completedPhotos={job.completedPhotos}
                        canAddPhotos={user?.role !== 'Vendor'}
                        isUploading={isUploading}
                        uploadProgress={uploadProgress}
                        showAddPhotoMenu={showAddPhotoMenu}
                        setShowAddPhotoMenu={setShowAddPhotoMenu}
                        showPhotoInput={showPhotoInput}
                        setShowPhotoInput={setShowPhotoInput}
                        newPhotoUrl={newPhotoUrl}
                        setNewPhotoUrl={setNewPhotoUrl}
                        isProcessing={isProcessing}
                        isDeletingPhoto={isDeletingPhoto}
                        onPhotoUpload={handlePhotoUpload}
                        onAddPhotoUrl={async () => {
                            if (!newPhotoUrl.trim()) { return; }
                            setIsProcessing(true);
                            try {
                                await addJobPhotos(job.id, [newPhotoUrl]);
                                setNewPhotoUrl('');
                                setShowPhotoInput(false);
                            } catch (e) { showError(e); }
                            finally { setIsProcessing(false); }
                        }}
                        onDeletePhoto={handleDeletePhoto}
                    />

                    {/* Notes Section */}
                    <JobNotesSection
                        notes={notes}
                        noteContent={noteContent}
                        onChangeNoteContent={setNoteContent}
                        onAddNote={handleAddNote}
                        isSubmitting={isProcessing}
                    />

                    {/* Point of Contact Section */}
                    <JobContactSection job={job} />

                    {/* Padding for footer */}
                    <View style={{ height: 100 }} />
                </View>
            </ScrollView>

            {(user?.role === 'Admin' ||
                job.status === JobStatus.INVOICED ||
                (user?.role === 'Vendor' &&
                    (job.status === JobStatus.ASSIGNED ||
                        job.status === JobStatus.ACCEPTED ||
                        job.status === 'ReachedOut' ||
                        job.status === 'ApptSet' ||
                        job.status === JobStatus.SALE))) && (
            <View style={[styles.footerActions, { paddingBottom: Math.max(24, insets.bottom + 12) }]}>
                {user?.role === 'Vendor' && job.status === JobStatus.ASSIGNED && (
                    <View style={{ flexDirection: 'row', gap: 12 }}>
                        <Button
                            mode="outlined"
                            style={[styles.mainActionBtn, { flex: 1, borderColor: '#6366F1' }]}
                            contentStyle={{ height: 56 }}
                            textColor="#6366F1"
                            icon="message-outline"
                            onPress={() => (navigation as any).navigate('Chat', { otherUserId: 'admin', otherUserName: 'Elite Admin' })}
                        >
                            Message Admin
                        </Button>
                        <Button
                            mode="contained"
                            style={[styles.mainActionBtn, { flex: 1 }]}
                            contentStyle={{ height: 56 }}
                            onPress={async () => {
                                setIsProcessing(true);
                                try {
                                    await acceptJob(job.id);
                                } catch (e) {
                                    showError(e);
                                } finally {
                                    setIsProcessing(false);
                                }
                            }}
                            loading={isProcessing}
                        >
                            Accept Order
                        </Button>
                    </View>
                )}
                {user?.role === 'Vendor' && job.status === JobStatus.ACCEPTED && (
                    <View style={{ flexDirection: 'row', gap: 12 }}>
                        <Button
                            mode="contained"
                            style={[styles.mainActionBtn, { flex: 1 }]}
                            contentStyle={{ height: 56 }}
                            buttonColor="#F59E0B"
                            icon="phone-outline"
                            onPress={async () => {
                                setIsProcessing(true);
                                try {
                                    await reachOut(job.id);
                                    // Removed goBack() to show the updated status in-place
                                } catch (e) {
                                    showError(e);
                                } finally {
                                    setIsProcessing(false);
                                }
                            }}
                            loading={isProcessing}
                        >
                            Reached Out
                        </Button>
                        <Button
                            mode="contained"
                            style={[styles.mainActionBtn, { flex: 1 }]}
                            contentStyle={{ height: 56 }}
                            buttonColor="#10B981"
                            icon="currency-usd"
                            onPress={openSaleDialog}
                            loading={isProcessing}
                        >
                            Mark as Sale
                        </Button>
                    </View>
                )}
                {user?.role === 'Vendor' && job.status === 'ReachedOut' && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#EC4899"
                        icon="calendar-clock"
                        onPress={async () => {
                            setIsProcessing(true);
                            try {
                                await setAppointment(job.id);
                            } catch (e) {
                                showError(e);
                            } finally {
                                setIsProcessing(false);
                            }
                        }}
                    >
                        Set Appointment
                    </Button>
                )}
                {user?.role === 'Vendor' && job.status === 'ApptSet' && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#10B981"
                        icon="currency-usd"
                        onPress={openSaleDialog}
                        loading={isProcessing}
                    >
                        Submit Sale
                    </Button>
                )}
                {user?.role === 'Vendor' && job.status === JobStatus.SALE && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#059669"
                        icon="check-decagram"
                        onPress={async () => {
                            setIsProcessing(true);
                            try {
                                await completeJob(job.id, []);
                            } catch (e) {
                                showError(e);
                            } finally {
                                setIsProcessing(false);
                            }
                        }}
                    >
                        Finalize & Complete
                    </Button>
                )}
                {user?.role === 'Admin' && adminMayMarkVendorJobComplete(job) && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#059669"
                        icon="check-decagram"
                        loading={isProcessing}
                        onPress={() => {
                            Alert.alert(
                                'Mark job complete',
                                'Move this job to Completed? Use this when the work is done but the vendor forgot to tap “Finalize & Complete”.',
                                [
                                    { text: 'Cancel', style: 'cancel' },
                                    {
                                        text: 'Mark complete',
                                        style: 'default',
                                        onPress: async () => {
                                            setIsProcessing(true);
                                            try {
                                                await completeJob(job.id, []);
                                            } catch (e) {
                                                showError(e, 'Could not mark the job complete. Please try again.');
                                            } finally {
                                                setIsProcessing(false);
                                            }
                                        },
                                    },
                                ],
                            );
                        }}
                    >
                        Finalize & Complete (Admin)
                    </Button>
                )}
                {user?.role === 'Admin' && (
                    <Button
                        mode="outlined"
                        style={[styles.mainActionBtn, { marginTop: 8, borderColor: '#6366F1' }]}
                        contentStyle={{ height: 48 }}
                        textColor="#6366F1"
                        icon="swap-horizontal-bold"
                        onPress={() => setStageDialogVisible(true)}
                        loading={isProcessing}
                    >
                        Change Stage Override
                    </Button>
                )}
                {user?.role === 'Admin' && job.status === JobStatus.COMPLETED && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#6366F1"
                        icon="file-document-outline"
                        onPress={async () => {
                            setIsProcessing(true);
                            try {
                                await requestInvoice(job.id);
                            } catch (e) { showError(e); }
                            finally { setIsProcessing(false); }
                        }}
                        loading={isProcessing}
                    >
                        Request Vendor Invoice
                    </Button>
                )}
                {job.status === JobStatus.INVOICE_REQUESTED && user?.role === 'Admin' && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#F97316"
                        disabled
                    >
                        Pending Vendor Response
                    </Button>
                )}
                {job.status === JobStatus.INVOICED && (
                    <Button
                        mode="contained"
                        style={styles.mainActionBtn}
                        contentStyle={{ height: 56 }}
                        buttonColor="#0F172A"
                        disabled
                    >
                        Order Archived & Invoiced
                    </Button>
                )}
            </View>
            )}

            <Portal>
                <Dialog visible={saleDialogVisible} onDismiss={() => setSaleDialogVisible(false)}>
                    <Dialog.Title>Record Sale</Dialog.Title>
                    <Dialog.Content>
                        <TextInput
                            label="Contract amount ($)"
                            value={saleAmount}
                            onChangeText={setSaleAmount}
                            keyboardType="decimal-pad"
                            mode="outlined"
                            left={<TextInput.Affix text="$" />}
                            style={{ marginBottom: 12 }}
                        />
                        <TextInput
                            label="Work start date (YYYY-MM-DD)"
                            value={saleStartDate}
                            onChangeText={setSaleStartDate}
                            mode="outlined"
                            placeholder="2026-06-13"
                        />
                    </Dialog.Content>
                    <Dialog.Actions>
                        <Button onPress={() => setSaleDialogVisible(false)}>Cancel</Button>
                        <Button mode="contained" onPress={submitSale} loading={isProcessing}>Confirm Sale</Button>
                    </Dialog.Actions>
                </Dialog>

                <Dialog visible={amountDialogVisible} onDismiss={() => setAmountDialogVisible(false)}>
                    <Dialog.Title>Edit Invoice Amount</Dialog.Title>
                    <Dialog.Content>
                        <Text variant="bodyMedium" style={{ color: '#64748B', marginBottom: 12 }}>
                            This is the amount the customer is invoiced and pays.
                        </Text>
                        <TextInput
                            label="Amount ($)"
                            value={amountValue}
                            onChangeText={setAmountValue}
                            keyboardType="decimal-pad"
                            mode="outlined"
                            left={<TextInput.Affix text="$" />}
                        />
                    </Dialog.Content>
                    <Dialog.Actions>
                        <Button onPress={() => setAmountDialogVisible(false)}>Cancel</Button>
                        <Button mode="contained" onPress={submitAmount} loading={isProcessing}>Save</Button>
                    </Dialog.Actions>
                </Dialog>

                <Dialog
                    visible={stageDialogVisible}
                    onDismiss={() => setStageDialogVisible(false)}
                    style={{ maxHeight: '80%', borderRadius: 20, backgroundColor: '#FFFFFF' }}
                >
                    <Dialog.Title style={{ fontWeight: 'bold', color: '#1E293B' }}>
                        Change Job Stage (Admin)
                    </Dialog.Title>
                    <Dialog.ScrollArea style={{ paddingHorizontal: 16 }}>
                        <ScrollView style={{ maxHeight: 380 }}>
                            <Text variant="bodySmall" style={{ color: '#64748B', marginBottom: 12 }}>
                                Select a stage to update this job. Any vendor skipped stages or missed completions can be overridden directly.
                            </Text>
                            {ALL_LIFECYCLE_STAGES.map((stage) => {
                                const isCurrent = job.status.toLowerCase().replace(/\s+/g, '') === stage.status.toLowerCase().replace(/\s+/g, '');
                                return (
                                    <Surface
                                        key={stage.status}
                                        style={[
                                            styles.stageOptionCard,
                                            isCurrent && { borderColor: stage.color, backgroundColor: `${stage.color}10`, borderWidth: 2 }
                                        ]}
                                        elevation={0}
                                    >
                                        <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1 }}>
                                            <Avatar.Icon
                                                size={38}
                                                icon={stage.icon}
                                                style={{ backgroundColor: `${stage.color}20`, marginRight: 12 }}
                                                color={stage.color}
                                            />
                                            <View style={{ flex: 1 }}>
                                                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                                    <Text variant="titleSmall" style={{ fontWeight: 'bold', color: '#1E293B' }}>
                                                        {stage.label}
                                                    </Text>
                                                    {isCurrent && (
                                                        <Chip compact style={{ marginLeft: 8, height: 22, backgroundColor: stage.color }}>
                                                            <Text style={{ color: '#FFF', fontSize: 10, fontWeight: 'bold' }}>Current</Text>
                                                        </Chip>
                                                    )}
                                                </View>
                                                <Text variant="bodySmall" style={{ color: '#64748B' }}>
                                                    {stage.desc}
                                                </Text>
                                            </View>
                                        </View>
                                        <Button
                                            mode={isCurrent ? 'text' : 'contained-tonal'}
                                            compact
                                            disabled={isCurrent || isProcessing}
                                            onPress={() => handleAdminChangeStage(stage.status)}
                                            style={{ marginLeft: 8 }}
                                        >
                                            {isCurrent ? 'Active' : 'Set'}
                                        </Button>
                                    </Surface>
                                );
                            })}
                        </ScrollView>
                    </Dialog.ScrollArea>
                    <Dialog.Actions>
                        <Button onPress={() => setStageDialogVisible(false)}>Close</Button>
                    </Dialog.Actions>
                </Dialog>
            </Portal>
        </SafeAreaView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#F8FAFC',
    },
    centered: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    topNav: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingTop: 12,
        paddingBottom: 16,
    },
    headerTitle: {
        fontWeight: '900',
        color: '#1E293B',
    },
    statusChip: {
        borderRadius: 12,
        minHeight: 32,
    },
    contentBody: {
        paddingHorizontal: 20,
        paddingBottom: 100,
    },
    section: {
        marginBottom: 24,
    },
    sectionTitle: {
        fontWeight: '900',
        color: '#1E293B',
        marginBottom: 12,
    },
    descriptionCard: {
        backgroundColor: '#FFFFFF',
        borderRadius: 20,
        borderWidth: 1,
        borderColor: '#F1F5F9',
    },
    descriptionText: {
        color: '#475569',
        lineHeight: 24,
    },
    invoiceUploadBox: {
        backgroundColor: '#FFFFFF',
        padding: 20,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: '#F1F5F9',
    },
    noteInput: {
        backgroundColor: '#FFFFFF',
        fontSize: 14,
    },
    otherDetailsBox: {
        marginTop: 20,
        paddingTop: 20,
        borderTopWidth: 1,
        borderTopColor: '#F1F5F9',
    },
    dimensionsBox: {
        marginTop: 16,
        padding: 14,
        backgroundColor: '#F8FAFC',
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#E2E8F0',
    },
    dimensionsTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 6,
    },
    dimensionsSubLabel: {
        fontSize: 11,
        fontWeight: 'bold',
        color: '#6366F1',
        marginLeft: 8,
        letterSpacing: 0.5,
    },
    dimensionsContentText: {
        color: '#1E293B',
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '500',
    },
    itemDetailRow: {
        paddingVertical: 12,
    },
    itemSeparator: {
        borderBottomWidth: 1,
        borderBottomColor: '#F1F5F9',
    },
    itemTitleRow: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 4,
    },
    itemTitleText: {
        fontWeight: 'bold',
        color: '#1E293B',
    },
    itemDescriptionText: {
        color: '#475569',
    },
    infoCard: {
        backgroundColor: '#F8FAFC',
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: '#E2E8F0',
    },
    subLabel: {
        color: '#94A3B8',
        fontWeight: 'bold',
        marginBottom: 8,
    },
    contactCard: {
        backgroundColor: '#FFFFFF',
        padding: 16,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: '#F1F5F9',
    },
    contactRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    contactInfo: {
        flex: 1,
        marginLeft: 16,
    },
    contactName: {
        fontWeight: 'bold',
        color: '#1E293B',
    },
    contactType: {
        color: '#94A3B8',
    },
    footerActions: {
        padding: 24,
        backgroundColor: '#FFFFFF',
        borderTopWidth: 1,
        borderTopColor: '#F1F5F9',
        position: 'absolute',
        bottom: 0,
        width: '100%',
    },
    mainActionBtn: {
        borderRadius: 16,
    },
    stageOptionCard: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: 12,
        borderRadius: 14,
        backgroundColor: '#F8FAFC',
        borderWidth: 1,
        borderColor: '#E2E8F0',
        marginBottom: 8,
    },
    assignmentCard: {
        padding: 16,
        borderRadius: 16,
        backgroundColor: '#FFFFFF',
        marginBottom: 12,
        borderWidth: 1,
        borderColor: '#F1F5F9',
    },
    assignmentTop: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        marginBottom: 8,
    },
    assignmentId: {
        color: '#94A3B8',
        fontWeight: 'bold',
        letterSpacing: 0.5,
    },
    assignmentDesc: {
        color: '#1E293B',
        lineHeight: 20,
        marginBottom: 4,
    },
    assignmentBottom: {
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
    },
    vendorMiniLink: {
        flexDirection: 'row',
        alignItems: 'center',
    },
});

export default JobDetailsScreen;
